/**
 * 任务描述 / 评论 / 新建任务的所见即所得编辑器（CommentEditor `lists`）的 Markdown 规则：编辑器里看到的块和详情页 TeamMarkdown 渲染出来的一一对应。
 *
 * - 读：用 marked 按 CommonMark/GFM 切块（和详情页的 remark 同一套语法）。标题、段落、引用、列表（可嵌套、任务清单）、分隔线、
 *   ``` 代码块（richCode）、`$$` 公式块（richMath）、表格、图片、文件卡片是编辑器节点；加粗、斜体、删除线、`==高亮==`、链接、`行内代码` 是标记，提及是 chip；
 *   编辑器不认识的块和行内片段（HTML、链接定义……）原样留成等宽文字（rawBlock / rawInline），保存时一字不差。
 * - 写：块和块之间空一行（段落下面紧跟的列表只换一行，渲染一样），Shift+Enter 是 `  \n` 硬换行；文字里会被 Markdown 当成语法的
 *   字符（`*` `` ` `` `[` 行首的 `#` `>` `-` 等）加反斜杠，中文和普通标点不动；加粗 / 斜体两侧的空格挪到记号外面。
 * - 输入：空段落里再回车不再多出空段（段落之间本来就空一行，存下来也是一行）；「```」回车或「```语言 」变代码块，代码块里回车换行、末尾连按两次回车或 ↓ 出来、开头退格变回段落；
 *   `文字` 打完右边的反引号就变行内代码，`$公式$` 打完右边的 `$` 就变行内公式，「$$」回车变空公式块；已经在列表项里再打「- 」「1. 」只吞掉标记，不会多出一层「• •」；
 *   列表项开头打「[ ] 」变任务项（richNodes）；# 标题、> 引用、--- 分隔线、**加粗** *斜体* ~~删除线~~ 的输入规则来自 StarterKit。
 */
import { Extension, InputRule, Mark, markInputRule, type JSONContent } from '@tiptap/core';
import { exitCode } from '@tiptap/pm/commands';
import type { Fragment, Node as PMNode } from '@tiptap/pm/model';
import { TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import Highlight from '@tiptap/extension-highlight';
import { TableKit } from '@tiptap/extension-table';
import Typography from '@tiptap/extension-typography';
import StarterKit from '@tiptap/starter-kit';
import { Marked, type Token, type TokenizerAndRendererExtension, type Tokens } from 'marked';

import { MENTION_RE, mentionMarkdown, SLASH_SKILL_RE } from '../issues/mentions';
import { previewBlobId, splitHtmlImages } from '../issues/markdownMedia';
import { attachmentIdOf, attachmentRef } from './attachmentImage';
import { matchHighlightAt } from './highlightMatch';
import { CodeBlock, splitFenceInfo } from './richCode';
import { INLINE_MATH_SOURCE, RICH_MATH_EXTENSIONS } from './richMath';
import { RICH_NODE_EXTENSIONS } from './richNodes';

const MENTION_NODE = 'teamMention';
const FULL_MENTION = new RegExp(`^${MENTION_RE.source}$`);
const FULL_SLASH_SKILL = new RegExp(`^${SLASH_SKILL_RE.source}$`);

// ---------------------------------------------------------------- 节点

/** 行内代码：样子照详情页的行内 code */
export const InlineCode = Mark.create({
  name: 'code',
  excludes: '',
  code: true,
  inclusive: false,
  exitable: true,
  parseHTML: () => [{ tag: 'code' }],
  renderHTML: () => [
    'code',
    { class: 'font-mono rounded-[6px] px-[0.4em] py-[0.2em] bg-[var(--msg-md-inline-code-bg)]' },
    0,
  ],
  addInputRules() {
    return [markInputRule({ find: /(?<!`)`([^`]+)`$/, type: this.type })];
  },
});

/** 已经在列表项里时再打列表标记：只吞掉标记（打字习惯），不变成「- 文字」或嵌套的一层 */
const SwallowListMarker = Extension.create({
  name: 'teamSwallowListMarker',
  priority: 1000,
  addInputRules: () => [
    new InputRule({
      find: /^(?:[-+*•]|\d{1,9}[.)])\s$|^\d{1,9}、$/,
      handler: ({ state, range }) => {
        const $from = state.doc.resolve(range.from);
        if ($from.depth < 2 || $from.node(-1).type.name !== 'listItem') return null;
        state.tr.delete(range.from, range.to);
      },
    }),
  ],
});

/** 标题、加粗、斜体、删除线、链接、引用、分隔线用 StarterKit（文档、段落、列表、代码用我们自己的，见 CommentEditor / ComposerListNodes） */
const STARTER_KIT = StarterKit.configure({
  document: false,
  paragraph: false,
  text: false,
  hardBreak: false,
  undoRedo: false,
  bulletList: false,
  orderedList: false,
  listItem: false,
  listKeymap: false,
  codeBlock: false,
  code: false,
  underline: false,
  trailingNode: false,
  link: {
    openOnClick: false,
    autolink: true,
    linkOnPaste: true,
    isAllowedUri: (url, { defaultValidate }) => Boolean(previewBlobId(url)) || defaultValidate(url),
  },
});

// Highlight：`==文字==` 输入规则、⌘⇧H；Typography：`->` 变 →、弯引号等（代码块、行内代码里 tiptap 的输入规则本来就不跑）；
// `^2` 变 ²、`1/2` 变 ½ 关掉，否则 `$x^2$`、`$1/2$` 这类公式源码打出来就被改坏
export const RICH_EXTENSIONS = [
  STARTER_KIT,
  TableKit.configure({ table: { resizable: false } }),
  Highlight.configure({ multicolor: false }),
  Typography.configure({ superscriptTwo: false, superscriptThree: false, oneHalf: false, oneQuarter: false, threeQuarters: false }),
  ...RICH_NODE_EXTENSIONS,
  CodeBlock,
  ...RICH_MATH_EXTENSIONS,
  InlineCode,
  SwallowListMarker,
];

/** 编辑器根节点上的字号、行高、块间距和各种块的样式，和 Solo 消息正文（15px / 1.6）、详情页渲染（MarkdownRenderer）同一档 */
export const RICH_EDITOR_CLASS =
  'text-15 leading-[1.6] [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&_p]:my-2 [&_li>p]:my-0 [&_li+li]:mt-1 ' +
  '[&_ul]:my-2 [&_ul]:ml-6 [&_ul]:list-disc [&_ol]:my-2 [&_ol]:ml-6 [&_ol]:list-decimal ' +
  '[&_h1]:mb-2 [&_h1]:mt-4 [&_h1]:text-xl [&_h1]:font-semibold [&_h2]:mb-2 [&_h2]:mt-4 [&_h2]:text-lg [&_h2]:font-semibold ' +
  '[&_h3]:mb-1.5 [&_h3]:mt-3 [&_h3]:text-base [&_h3]:font-semibold [&_h4]:mt-3 [&_h4]:font-semibold [&_h5]:mt-3 [&_h5]:font-semibold [&_h6]:mt-3 [&_h6]:font-semibold ' +
  '[&_blockquote]:my-2 [&_blockquote]:border-l-2 [&_blockquote]:border-[var(--border-default)] [&_blockquote]:pl-3 [&_blockquote]:text-[var(--text-secondary)] ' +
  '[&_hr]:my-4 [&_hr]:border-[var(--border-default)] [&_a]:cursor-text [&_a]:underline [&_a]:underline-offset-2 ' +
  '[&_li[data-checked]]:relative [&_li[data-checked]]:list-none [&_li[data-checked]>input]:absolute [&_li[data-checked]>input]:-left-5 [&_li[data-checked]>input]:top-[0.45em] ' +
  '[&_li[data-checked]>input]:size-4 [&_li[data-checked]>input]:cursor-pointer [&_li[data-checked]>input]:accent-[var(--text-primary)] ' +
  '[&_li[data-checked=true]>p]:text-[var(--text-tertiary)] [&_li[data-checked=true]>p]:line-through ' +
  '[&_table]:my-2 [&_table]:border-collapse [&_td]:min-w-[3rem] [&_td]:border [&_td]:border-[var(--border-default)] [&_td]:px-2 [&_td]:py-1 ' +
  '[&_th]:min-w-[3rem] [&_th]:border [&_th]:border-[var(--border-default)] [&_th]:bg-[var(--surface-chip)] [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_th]:font-semibold ' +
  '[&_.selectedCell]:bg-[var(--surface-hover)]';

// ---------------------------------------------------------------- 按键

function insideCode(view: EditorView): boolean {
  return view.state.selection.$from.parent.type.name === 'codeBlock';
}

/** 代码块和「```」回车；返回 true 表示处理掉了 */
export function richKeyDown(view: EditorView, event: KeyboardEvent): boolean {
  const { state } = view;
  const { $from, empty } = state.selection;
  const atEnd = empty && $from.parentOffset === $from.parent.content.size;
  if (insideCode(view)) {
    if (event.key === 'Enter') {
      const text = $from.parent.textContent;
      // 末尾已经空了两行：去掉这两行，跳到代码块下面
      if (atEnd && text.endsWith('\n\n')) {
        view.dispatch(state.tr.delete($from.pos - 2, $from.pos));
        return exitCode(view.state, view.dispatch);
      }
      view.dispatch(state.tr.insertText('\n').scrollIntoView());
      return true;
    }
    if (event.key === 'ArrowDown' && atEnd && $from.after() === state.doc.content.size)
      return exitCode(state, view.dispatch);
    if (event.key === 'Backspace' && empty && $from.parentOffset === 0) {
      view.dispatch(
        state.tr.setBlockType($from.before(), $from.after(), state.schema.nodes.paragraph),
      );
      return true;
    }
    return false;
  }
  // 空段落里再按回车不再多出一个空段：段落之间本来就隔着一行，多出的空段存成 Markdown 时会被去掉，弹窗里看到的就和存下来的不一样
  if (
    event.key === 'Enter' &&
    !event.shiftKey &&
    empty &&
    $from.depth === 1 &&
    $from.parent.type.name === 'paragraph' &&
    $from.parent.content.size === 0
  ) {
    return true;
  }
  // 「$$」回车：换成一个空公式块，直接进编辑
  if (
    event.key === 'Enter' &&
    !event.shiftKey &&
    atEnd &&
    $from.depth === 1 &&
    $from.parent.type.name === 'paragraph' &&
    $from.parent.textContent === '$$'
  ) {
    view.dispatch(
      state.tr
        .replaceWith($from.before(), $from.after(), state.schema.nodes.blockMath.create())
        .scrollIntoView(),
    );
    return true;
  }
  if (event.key === 'Enter' && !event.shiftKey && atEnd && $from.parent.type.name === 'paragraph') {
    const m = /^```([\w+#-]*)$/.exec($from.parent.textContent);
    if (!m) return false;
    const tr = state.tr.delete($from.start(), $from.end());
    tr.setBlockType($from.start(), $from.start(), state.schema.nodes.codeBlock, {
      language: m[1] || null,
    });
    tr.setSelection(TextSelection.create(tr.doc, $from.start()));
    view.dispatch(tr.scrollIntoView());
    return true;
  }
  return false;
}

// ---------------------------------------------------------------- Markdown → 文档

type Mk = { type: string; attrs?: Record<string, unknown> };

/** `==文字==`：边界规则和只读渲染（remarkHighlight）共用 highlightMatch，里面的加粗、链接等照常解析 */
const highlightToken: TokenizerAndRendererExtension = {
  name: 'highlight',
  level: 'inline',
  start: (src: string) => src.indexOf('=='),
  tokenizer(src: string) {
    const hit = matchHighlightAt(src, 0);
    return hit ? { type: 'highlight', raw: src.slice(0, hit.end), tokens: this.lexer.inlineTokens(hit.inner) } : undefined;
  },
};
/** `==高亮==`（上面的 highlightToken）和公式：行内 `$公式$`（规则见 richMath）和整块 `$$\n公式\n$$` / 一行写完的 `$$公式$$`；marked 不认识，在这里补上 */
const richMarked = new Marked({
  extensions: [
    highlightToken,
    {
      name: 'blockMath',
      level: 'block',
      start: (src: string) => src.search(/^ {0,3}\$\$/m),
      tokenizer(src: string) {
        const fenced = /^ {0,3}\$\$[ \t]*\n([\s\S]*?)\n[ \t]*\$\$[ \t]*(?:\n|$)/.exec(src);
        const line = fenced ? null : /^ {0,3}\$\$([^\n$]+)\$\$[ \t]*(?:\n|$)/.exec(src);
        const m = fenced ?? line;
        return m
          ? { type: 'blockMath', raw: m[0], expression: m[1].trim(), multiline: !!fenced }
          : undefined;
      },
    },
    {
      name: 'inlineMath',
      level: 'inline',
      start: (src: string) => src.indexOf('$'),
      tokenizer(src: string) {
        const m = new RegExp(`^${INLINE_MATH_SOURCE}(?!\\d)`).exec(src);
        return m ? { type: 'inlineMath', raw: m[0], expression: m[1] } : undefined;
      },
    },
  ],
});

function htmlImageNodes(raw: string): JSONContent[] | null {
  return splitHtmlImages(raw)?.map((part) => typeof part === 'string'
    ? { type: 'rawInline', attrs: { raw: part } }
    : { type: 'image', attrs: { src: part.src, alt: part.alt, sourceHtml: part.raw,
      imageWidth: part.dimensions?.width ?? null, imageHeight: part.dimensions?.height ?? null } }) ?? null;
}

function inline(tokens: Token[], marks: Mk[] = []): JSONContent[] {
  const out: JSONContent[] = [];
  const text = (s: string, extra: Mk[] = []) =>
    s.split('\n').forEach((part, i) => {
      if (i) out.push({ type: 'hardBreak' });
      if (part)
        out.push({
          type: 'text',
          text: part,
          ...(marks.length + extra.length ? { marks: [...marks, ...extra] } : {}),
        });
    });
  for (const tok of tokens) {
    const mention = tok.type === 'link' ? FULL_MENTION.exec(tok.raw) : null;
    const skill = tok.type === 'link' ? FULL_SLASH_SKILL.exec(tok.raw) : null;
    if (mention)
      out.push({
        type: MENTION_NODE,
        attrs: { kind: mention[2], id: mention[3], label: mention[1].replace(/^@/, '') },
      });
    else if (skill) out.push({ type: MENTION_NODE, attrs: { kind: 'skill', id: skill[2], label: skill[1] } });
    else if (tok.type === 'inlineMath')
      out.push({
        type: 'inlineMath',
        attrs: { expression: (tok as Tokens.Generic).expression },
        ...(marks.length ? { marks } : {}),
      });
    else if (tok.type === 'codespan') text((tok as Tokens.Codespan).text, [{ type: 'code' }]);
    else if (tok.type === 'br') out.push({ type: 'hardBreak' });
    else if (tok.type === 'escape') text((tok as Tokens.Escape).text);
    else if (tok.type === 'strong')
      out.push(...inline((tok as Tokens.Strong).tokens, [...marks, { type: 'bold' }]));
    else if (tok.type === 'em')
      out.push(...inline((tok as Tokens.Em).tokens, [...marks, { type: 'italic' }]));
    else if (tok.type === 'del')
      out.push(...inline((tok as Tokens.Del).tokens, [...marks, { type: 'strike' }]));
    else if (tok.type === 'highlight')
      out.push(...inline((tok as Tokens.Generic).tokens ?? [], [...marks, { type: 'highlight' }]));
    else if (tok.type === 'link') {
      const link = tok as Tokens.Link;
      out.push(...inline(link.tokens, [...marks, { type: 'link', attrs: { href: link.href } }]));
    } else if (tok.type === 'image') {
      const img = tok as Tokens.Image;
      out.push({ type: 'image', attrs: { src: img.href, alt: img.text, title: img.title } });
    } else if (tok.type === 'html') {
      const raw = (tok as Tokens.HTML).raw;
      if (/^<br\s*\/?>$/i.test(raw)) out.push({ type: 'hardBreak' });
      else out.push(...(htmlImageNodes(raw) ?? [{ type: 'rawInline', attrs: { raw } }]));
    } else if ('tokens' in tok && Array.isArray(tok.tokens) && tok.tokens.length)
      out.push(...inline(tok.tokens as Token[], marks));
    else text('text' in tok && typeof tok.text === 'string' ? tok.text : tok.raw);
  }
  return out;
}

const paragraph = (content: JSONContent[]): JSONContent =>
  content.length ? { type: 'paragraph', content } : { type: 'paragraph' };
const trimEnd = (s: string) => s.replace(/\n+$/, '');
const rawBlock = (raw: string): JSONContent => ({
  type: 'rawBlock',
  ...(trimEnd(raw) ? { content: [{ type: 'text', text: trimEnd(raw) }] } : {}),
});

function blocks(tokens: Token[]): JSONContent[] {
  const out: JSONContent[] = [];
  for (const tok of tokens) {
    if (tok.type === 'space') continue;
    if (tok.type === 'paragraph' || tok.type === 'text') {
      const t = tok as Tokens.Paragraph | Tokens.Text;
      const only = t.tokens?.length === 1 ? t.tokens[0] : null;
      const file = only?.type === 'link' ? attachmentIdOf((only as Tokens.Link).href) : null;
      if (file)
        out.push({ type: 'fileCard', attrs: { id: file, name: (only as Tokens.Link).text } });
      else
        out.push(
          paragraph(
            inline(
              t.tokens ?? [{ type: 'text', raw: trimEnd(t.raw), text: trimEnd(t.raw) } as Token],
            ),
          ),
        );
    } else if (tok.type === 'heading') {
      const h = tok as Tokens.Heading;
      out.push({
        type: 'heading',
        attrs: { level: h.depth },
        ...(h.tokens.length ? { content: inline(h.tokens) } : {}),
      });
    } else if (tok.type === 'blockquote') {
      const content = blocks((tok as Tokens.Blockquote).tokens);
      out.push({ type: 'blockquote', content: content.length ? content : [{ type: 'paragraph' }] });
    } else if (tok.type === 'hr') out.push({ type: 'horizontalRule' });
    else if (tok.type === 'code') {
      const code = tok as Tokens.Code;
      out.push({
        type: 'codeBlock',
        attrs: splitFenceInfo(code.lang),
        ...(code.text ? { content: [{ type: 'text', text: code.text }] } : {}),
      });
    } else if (tok.type === 'blockMath') {
      const math = tok as Tokens.Generic;
      out.push({
        type: 'blockMath',
        attrs: { expression: math.expression, multiline: math.multiline },
      });
    } else if (tok.type === 'list') {
      const list = tok as Tokens.List;
      out.push({
        type: list.ordered ? 'orderedList' : 'bulletList',
        attrs: list.ordered ? { start: Number(list.start) || 1 } : {},
        content: list.items.map((item) => {
          const content = blocks(item.tokens);
          if (content[0]?.type !== 'paragraph') content.unshift({ type: 'paragraph' });
          return {
            type: 'listItem',
            ...(item.task ? { attrs: { checked: !!item.checked } } : {}),
            content,
          };
        }),
      });
    } else if (tok.type === 'table') {
      const table = tok as Tokens.Table;
      const cell = (type: string, c: Tokens.TableCell): JSONContent => ({
        type,
        ...(c.align ? { attrs: { align: c.align } } : {}),
        content: [paragraph(inline(c.tokens))],
      });
      out.push({
        type: 'table',
        content: [
          { type: 'tableRow', content: table.header.map((c) => cell('tableHeader', c)) },
          ...table.rows.map((row) => ({
            type: 'tableRow',
            content: row.map((c) => cell('tableCell', c)),
          })),
        ],
      });
    } else if (tok.type === 'html') {
      const images = htmlImageNodes(trimEnd(tok.raw));
      out.push(images ? paragraph(images) : rawBlock(tok.raw));
    } else out.push(rawBlock(tok.raw)); // 链接定义等原样保留
  }
  return out;
}

export function richMarkdownToDoc(md: string): JSONContent {
  const content = blocks(richMarked.lexer(md));
  return { type: 'doc', content: content.length ? content : [{ type: 'paragraph' }] };
}

// ---------------------------------------------------------------- 文档 → Markdown

const longestRun = (s: string) => Math.max(0, ...(s.match(/`+/g) ?? []).map((r) => r.length));
const PUNCT = /[!-/:-@[-`{-~]/;
const WORD = /[\p{L}\p{N}]/u;

/** 文字里会被当成 Markdown 语法的字符加反斜杠；`lineStart` 时行首的 `#` `>` `-` `+` `1.` 一并处理 */
export function escapeMarkdownText(s: string, lineStart = false): string {
  let out = s.replace(/[\\`*[<_~=]/g, (c, i: number) => {
    const prev = s[i - 1] ?? '';
    const next = s[i + 1] ?? '';
    if (c === '\\') return !next || PUNCT.test(next) ? '\\\\' : c;
    if (c === '<') return /[A-Za-z/!?]/.test(next) ? '\\<' : c;
    if (c === '_') return WORD.test(prev) && WORD.test(next) ? c : '\\_';
    if (c === '~') return prev === '~' || next === '~' ? '\\~' : c;
    if (c === '=') return prev === '=' || next === '=' ? '\\=' : c;
    return `\\${c}`;
  });
  if (lineStart)
    out = out.replace(
      /^(\s*)(#{1,6}(?=\s|$)|>|[-+](?=\s|$)|-{3,}|={3,}|\d{1,9}(?=[.)](?:\s|$)))/,
      (_m, sp: string, tok: string) => (/^\d/.test(tok) ? `${sp}${tok}\\` : `${sp}\\${tok}`),
    );
  return out;
}

const ESCAPE_HREF: Record<string, string> = {
  ' ': '%20',
  '(': '%28',
  ')': '%29',
  '<': '%3C',
  '>': '%3E',
};
const escapeHref = (href: string) => href.replace(/[ ()<>]/g, (c) => ESCAPE_HREF[c]);

const MARK_ORDER = ['link', 'highlight', 'bold', 'italic', 'strike'] as const;
const MARK_DELIMITER: Record<string, string> = { highlight: '==', bold: '**', italic: '*', strike: '~~' };

function leaf(child: PMNode, lineStart: boolean, br: string): string {
  const name = child.type.name;
  if (name === 'hardBreak') return br;
  if (name === MENTION_NODE)
    return mentionMarkdown(child.attrs.kind, child.attrs.id, child.attrs.label);
  if (name === 'image')
    return child.attrs.sourceHtml || `![${String(child.attrs.alt ?? '').replace(/[[\]]/g, '')}](${escapeHref(child.attrs.src ?? '')})`;
  if (name === 'rawInline') return child.attrs.raw;
  if (name === 'inlineMath') return child.attrs.expression ? `$${child.attrs.expression}$` : '';
  // 上传占位（uploadPlaceholder）还没有附件，不写进 Markdown
  if (name === 'uploadPlaceholder') return '';
  const text = child.text ?? '';
  if (child.marks.some((m) => m.type.name === 'code')) {
    const ticks = '`'.repeat(longestRun(text) + 1);
    const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
    return ticks + pad + text + pad + ticks;
  }
  return escapeMarkdownText(text, lineStart);
}

/** 把 nodes 按 MARK_ORDER[level] 起的标记一层层包起来；标记两侧的空白挪到记号外面（`** a**` 不成立） */
function serializeInline(nodes: PMNode[], level: number, br: string): string {
  if (level === MARK_ORDER.length)
    return nodes
      .map((n, i) => leaf(n, i === 0 || nodes[i - 1].type.name === 'hardBreak', br))
      .join('');
  const name = MARK_ORDER[level];
  const find = (n: PMNode) => n.marks.find((m) => m.type.name === name);
  let out = '';
  for (let i = 0; i < nodes.length;) {
    const mark = find(nodes[i]);
    let j = i + 1;
    while (j < nodes.length) {
      const other = find(nodes[j]);
      if (other ? !mark || !other.eq(mark) : mark) break;
      j++;
    }
    const group = nodes.slice(i, j);
    const inner = serializeInline(group, level + 1, br);
    const [, lead = '', core = '', tail = ''] = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner) ?? [];
    if (!mark || !core) out += inner;
    else if (name === 'link') {
      const href = String(mark.attrs.href ?? '');
      out +=
        group.map((n) => n.textContent).join('') === href
          ? inner
          : `${lead}[${core}](${escapeHref(href)})${tail}`;
    } else out += `${lead}${MARK_DELIMITER[name]}${core}${MARK_DELIMITER[name]}${tail}`;
    i = j;
  }
  return out;
}

function inlineMarkdown(node: PMNode, br = '  \n'): string {
  const kids: PMNode[] = [];
  node.forEach((c) => kids.push(c));
  return serializeInline(kids, 0, br);
}

const isList = (n: PMNode) => n.type.name === 'bulletList' || n.type.name === 'orderedList';

function tableMarkdown(table: PMNode): string {
  const rows: string[][] = [];
  const align: (string | null)[] = [];
  table.forEach((row, _o, r) => {
    const cells: string[] = [];
    row.forEach((cell, _co, c) => {
      const parts: string[] = [];
      cell.forEach((p) => parts.push(inlineMarkdown(p, '<br>')));
      cells.push(parts.filter(Boolean).join('<br>').replace(/\|/g, '\\|'));
      if (r === 0) align[c] = cell.attrs.align ?? null;
    });
    rows.push(cells);
  });
  const width = Math.max(1, ...rows.map((r) => r.length));
  const line = (cells: string[]) =>
    `| ${Array.from({ length: width }, (_, i) => cells[i] ?? '').join(' | ')} |`;
  const rule = Array.from(
    { length: width },
    (_, i) => ({ left: ':---', center: ':---:', right: '---:' })[align[i] as 'left'] ?? '---',
  );
  return [line(rows[0] ?? []), line(rule), ...rows.slice(1).map(line)].join('\n');
}

function blockMarkdown(node: PMNode): string {
  const name = node.type.name;
  if (name === 'codeBlock') {
    const fence = '`'.repeat(Math.max(3, longestRun(node.textContent) + 1));
    const info = [node.attrs.language, node.attrs.meta].filter(Boolean).join(' ');
    return `${fence}${info}\n${node.textContent}\n${fence}`;
  }
  if (name === 'rawBlock') return node.textContent;
  if (name === 'blockMath') {
    const expression = String(node.attrs.expression ?? '');
    return !expression
      ? ''
      : node.attrs.multiline || expression.includes('\n')
        ? `$$\n${expression}\n$$`
        : `$$${expression}$$`;
  }
  if (name === 'horizontalRule') return '---';
  if (name === 'fileCard')
    return `[${String(node.attrs.name).replace(/[[\]]/g, '')}](${attachmentRef(node.attrs.id)})`;
  if (name === 'table') return tableMarkdown(node);
  if (name === 'heading')
    return node.content.size ? `${'#'.repeat(node.attrs.level)} ${inlineMarkdown(node)}` : '';
  if (name === 'blockquote') {
    const body = blocksMarkdown(node);
    return body
      ? body
          .split('\n')
          .map((line) => (line ? `> ${line}` : '>'))
          .join('\n')
      : '';
  }
  if (isList(node)) {
    const start = Number(node.attrs.start) || 1;
    const items: string[] = [];
    node.forEach((item, _offset, index) => {
      const marker =
        (name === 'orderedList' ? `${start + index}. ` : '- ') +
        (item.attrs.checked == null ? '' : item.attrs.checked ? '[x] ' : '[ ] ');
      const pad = ' '.repeat(name === 'orderedList' ? `${start + index}. `.length : 2);
      let body = '';
      let prev: PMNode | null = null;
      item.forEach((child) => {
        // 项里的第二段要空一行才不会并进第一段；嵌套列表、代码块紧跟着写
        if (prev)
          body +=
            (isList(child) || child.type.name === 'codeBlock') && prev.type.name !== 'blockquote'
              ? '\n'
              : '\n\n';
        body += blockMarkdown(child);
        prev = child;
      });
      items.push(
        body
          .split('\n')
          .map((line, i) => (i ? (line ? pad + line : '') : marker + line))
          .join('\n'),
      );
    });
    return items.join('\n');
  }
  return node.content.size ? inlineMarkdown(node) : '';
}

/** 能直接接在段落下一行的列表（CommonMark：无序列表、从 1 开始的有序列表可以打断段落） */
const interruptsParagraph = (node: PMNode) =>
  node.type.name === 'bulletList' ||
  (node.type.name === 'orderedList' && (Number(node.attrs.start) || 1) === 1);

function blocksMarkdown(parent: { forEach(f: (node: PMNode) => void): void }): string {
  let out = '';
  let prev: PMNode | null = null;
  const each = (node: PMNode) => {
    const md = blockMarkdown(node);
    if (!md.trim()) return;
    if (prev) out += prev.type.name === 'paragraph' && interruptsParagraph(node) ? '\n' : '\n\n';
    out += md;
    prev = node;
  };
  parent.forEach(each);
  return out;
}

/** 整篇或复制出去的一段 → Markdown：块之间空一行（段落下面紧跟的列表除外，渲染一样），空段落不写 */
export function richToMarkdown(fragment: Fragment): string {
  return blocksMarkdown(fragment);
}
