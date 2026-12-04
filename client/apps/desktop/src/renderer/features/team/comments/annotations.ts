/**
 * 批注（照 Multica packages/core/drafts/reply-annotation.ts 与 comment-annotation-selection.ts）。
 * 批注只是本机草稿，发送时拼成普通 Markdown：每条批注是 `> ` 引用（标点转成实体，引用里的 `mention://`
 * 不会被服务端当成提及）+ 空行 + 意见；批注之间隔一个空段 `&nbsp;`；之后 `---` 接整体回复；开头的 /note 保留。
 */

export interface ReplyAnnotation {
  id: string;
  /** 评论 id；任务描述用 `description:<issueId>`，它不会成为回复目标 */
  sourceCommentId: string;
  sourceActorName: string;
  sourceRevision?: number;
  quote: string;
  note: string;
  /** 偏移量基于渲染后的可见文字，不是 Markdown */
  start: number;
  prefix: string;
  suffix: string;
}

export const MAX_REPLY_ANNOTATIONS = 20;
export const MAX_ANNOTATION_QUOTE_LENGTH = 4000;
export const DESCRIPTION_SOURCE_PREFIX = 'description:';

export function normalizeReplyAnnotations(value: unknown): ReplyAnnotation[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (a): a is ReplyAnnotation =>
        a != null &&
        typeof a === 'object' &&
        typeof a.id === 'string' &&
        typeof a.sourceCommentId === 'string' &&
        typeof a.sourceActorName === 'string' &&
        typeof a.quote === 'string' &&
        a.quote.trim().length > 0 &&
        a.quote.length <= MAX_ANNOTATION_QUOTE_LENGTH &&
        typeof a.note === 'string' &&
        a.note.trim().length > 0 &&
        Number.isInteger(a.start) &&
        a.start >= 0 &&
        typeof a.prefix === 'string' &&
        typeof a.suffix === 'string' &&
        (a.sourceRevision === undefined || Number.isInteger(a.sourceRevision)),
    )
    .slice(0, MAX_REPLY_ANNOTATIONS);
}

/** 只有引用不算指令：要有正文或至少一条批注意见。 */
export function hasReplyIntent(content: string, annotations: readonly ReplyAnnotation[]): boolean {
  return !!content.trim() || annotations.some((a) => !!a.note.trim());
}

/** 引用里的可见标点转成实体（含字面 mention:// 链接），渲染不变但服务端不会解析出提及。先转 &。 */
function quoteText(text: string): string {
  return (
    text
      .replace(/&/g, '&amp;')
      .replace(/[<>\\`*_[\]{}()#!|~:$+.=-]/g, (char) => `&#${char.charCodeAt(0)};`)
      // 行首空白保留成 &nbsp;（不变成列表嵌套 / 缩进代码块），Tab 按 4 列
      .replace(/^[ \t]+/, (indent) => {
        let columns = 0;
        for (const char of indent) columns += char === '\t' ? 4 - (columns % 4) : 1;
        return '&nbsp;'.repeat(columns);
      })
  );
}

export function composeAnnotatedReply(content: string, annotations: readonly ReplyAnnotation[]): string {
  const body = content.trim();
  const saved = annotations.filter((a) => a.note.trim());
  if (!saved.length) return body;
  // /note 必须仍是第一个词，批注不能改变触发
  const command = body.match(/^\/note(?=\s|$)/i)?.[0];
  const reply = command ? body.slice(command.length).trim() : body;
  const quotes = saved.map(
    (a) =>
      a.quote
        .split(/\r?\n/)
        .map((line) => `> ${quoteText(line)}`)
        .join('\n') + `\n\n${a.note.trim()}`,
  );
  const sections = [quotes.join('\n\n&nbsp;\n\n'), reply].filter(Boolean).join('\n\n---\n\n');
  return command ? `${command}\n\n${sections}` : sections;
}

/** 原文改过后，只在上下文唯一匹配时重新定位引用。 */
export function locateReplyAnnotation(text: string, annotation: ReplyAnnotation): number | null {
  const matches = (start: number) =>
    text.slice(start, start + annotation.quote.length) === annotation.quote &&
    text.slice(Math.max(0, start - annotation.prefix.length), start) === annotation.prefix &&
    text.slice(start + annotation.quote.length, start + annotation.quote.length + annotation.suffix.length) ===
      annotation.suffix;
  const candidates: number[] = [];
  for (let start = text.indexOf(annotation.quote); start !== -1; start = text.indexOf(annotation.quote, start + 1)) {
    if (matches(start)) candidates.push(start);
    if (candidates.length > 1) return null;
  }
  return candidates[0] ?? null;
}

// ---------------------------------------------------------------------------
// 选区 ↔ 可见文字
// ---------------------------------------------------------------------------

const EXCLUDED = 'button, input, textarea, [aria-hidden="true"], [hidden], script, style';
const BLOCKS = new Set(['P', 'DIV', 'LI', 'PRE', 'BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TR']);

/** 可见文字索引：块之间、代码里的换行保留，按钮等控件不算。截取和回到原位共用。 */
export function indexCommentText(root: HTMLElement) {
  let text = '';
  const nodes: { node: Text; start: number; end: number }[] = [];
  const newline = () => {
    if (text && !text.endsWith('\n')) text += '\n';
  };
  function visit(node: Node) {
    if (node.nodeType === Node.TEXT_NODE) {
      const value = node.textContent ?? '';
      nodes.push({ node: node as Text, start: text.length, end: text.length + value.length });
      text += value;
    } else if (node instanceof HTMLElement) {
      if (node.matches(EXCLUDED)) return;
      if (node.tagName === 'BR') {
        text += '\n';
        return;
      }
      const block = BLOCKS.has(node.tagName);
      if (block) newline();
      node.childNodes.forEach(visit);
      if (block) newline();
    }
  }
  root.childNodes.forEach(visit);
  return { text, nodes };
}

function contentRoot(node: Node): HTMLElement | null {
  return (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('[data-comment-content]') ?? null;
}

export interface CapturedSelection {
  sourceCommentId: string;
  quote: string;
  start: number;
  prefix: string;
  suffix: string;
  range: Range;
  root: HTMLElement;
}

/** 选区必须落在 card 里同一条评论（或描述）之内。 */
export function captureCommentSelection(card: HTMLElement, selection: Selection | null): CapturedSelection | null {
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return null;
  const range = selection.getRangeAt(0);
  const root = contentRoot(range.startContainer);
  if (!root || root !== contentRoot(range.endContainer) || !card.contains(root) || root.closest('[data-annotation-thread]') !== card) {
    return null;
  }
  const { text, nodes } = indexCommentText(root);
  const selected = nodes.filter(({ node }) => range.intersectsNode(node));
  const first = selected[0];
  const last = selected.at(-1);
  if (!first || !last) return null;
  const start = first.start + (range.startContainer === first.node ? range.startOffset : 0);
  const end = last.start + (range.endContainer === last.node ? range.endOffset : last.node.length);
  if (!text.slice(start, end).trim()) return null;
  return {
    sourceCommentId: root.dataset.commentContent!,
    quote: text.slice(start, end),
    start,
    prefix: text.slice(Math.max(0, start - 32), start),
    suffix: text.slice(end, end + 32),
    range: range.cloneRange(),
    root,
  };
}

export function annotationRange(root: HTMLElement, annotation: ReplyAnnotation): Range | null {
  const { text, nodes } = indexCommentText(root);
  const start = locateReplyAnnotation(text, annotation);
  if (start === null) return null;
  const end = start + annotation.quote.length;
  const first = nodes.find((n) => n.start <= start && n.end > start);
  const last = nodes.find((n) => n.start < end && n.end >= end);
  if (!first || !last) return null;
  const range = document.createRange();
  range.setStart(first.node, start - first.start);
  range.setEnd(last.node, end - last.start);
  return range;
}

export function findAnnotationSource(card: HTMLElement, sourceCommentId: string): HTMLElement | undefined {
  return Array.from(card.querySelectorAll<HTMLElement>('[data-comment-content]')).find(
    (node) => node.dataset.commentContent === sourceCommentId && node.closest('[data-annotation-thread]') === card,
  );
}
