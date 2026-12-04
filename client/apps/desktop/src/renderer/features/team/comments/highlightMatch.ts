/**
 * `==文字==` 高亮的边界规则（照 Multica editor/utils/highlight-match），编辑器的 Markdown 读取（richMarkdown）和
 * 只读渲染（remarkHighlight）共用，两边对「什么算高亮」不会各说各话：
 *
 * - 开头的 `==` 后面、结尾的 `==` 前面不能直接是空白（`==x==` 是高亮，`== x ==` 不是）
 * - 里面不能为空（`====` 是字面文字）
 * - 开头和结尾的 `==` 都不能落在代码 / 公式里（`==a `b==c` d==` 整段高亮，里面的 `==` 仍是代码）
 * - 不能跨空行（跨块）
 */

export interface Range {
  start: number;
  end: number;
}

const BLANK_LINE_RE = /\r?\n[ \t]*\r?\n/;

/** 里面的 `==` 不算语法的片段：围栏代码、块级公式、行内公式、行内代码；先出现的范围优先 */
export function findLiteralRanges(text: string): Range[] {
  const ranges: Range[] = [];
  const add = (re: RegExp) => {
    for (const m of text.matchAll(re)) {
      const start = m.index!;
      if (ranges.some((r) => start >= r.start && start < r.end)) continue;
      ranges.push({ start, end: start + m[0].length });
    }
  };
  add(/```[\s\S]*?```/g);
  add(/\$\$[\s\S]*?\$\$/g);
  add(/(?<!\$)\$(?!\$)[^$\n]+\$(?!\$)/g);
  add(/(?<!`)`(?!`)[^`\n]+`(?!`)/g);
  return ranges;
}

const isInside = (pos: number, ranges: Range[]) => ranges.some((r) => pos >= r.start && pos < r.end);

/**
 * 在 `i` 处试着匹配一段高亮；返回结尾（不含，即闭合 `==` 之后）和里面的文字，不成立返回 null。
 * 调用方已经算过代码范围时用 `ranges` 传进来（只读渲染里代码是单独的节点，传 `[]`）。
 */
export function matchHighlightAt(text: string, i: number, ranges?: Range[]): { end: number; inner: string } | null {
  if (text[i] !== '=' || text[i + 1] !== '=') return null;
  const innerStart = i + 2;
  if (innerStart >= text.length || /\s/.test(text[innerStart])) return null;
  const literal = ranges ?? findLiteralRanges(text);
  if (isInside(i, literal)) return null;
  const blank = text.slice(innerStart).search(BLANK_LINE_RE);
  const limit = blank === -1 ? text.length : innerStart + blank;
  for (let j = innerStart + 1; j <= limit && j + 1 < text.length; j++) {
    if (text[j] !== '=' || text[j + 1] !== '=') continue;
    if (isInside(j, literal) || /\s/.test(text[j - 1])) continue;
    return { end: j + 2, inner: text.slice(innerStart, j) };
  }
  return null;
}
