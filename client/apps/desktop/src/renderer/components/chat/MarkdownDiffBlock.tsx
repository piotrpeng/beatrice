/**
 * MarkdownDiffBlock
 * ---------------------------------------------------------------------------
 * Renders a markdown ```diff fenced code block as a row-by-row diff view —
 * line numbers in a gutter, a dedicated `+` / `-` symbol column, and the
 * changed-line text in GitHub-standard red/green.
 *
 * Why not reuse `DiffView`?
 * `DiffView` takes (oldString, newString) and runs `diff.diffLines()` to
 * compute the change set. Here the fenced ```diff body is *already* a diff
 * — every line is pre-prefixed with `+`, `-`, or a space by whoever wrote
 * the markdown. The two components share the same visual skeleton (and the
 * same `--diff-*-fg/bg` tokens), but the input semantics are different
 * enough that wedging both into one component would just hide the seam.
 *
 * Performance:
 * - Fenced diffs have no length limit; a model can stream a whole-file diff.
 *   Above `DIFF_VIRTUALIZE_THRESHOLD` rows we mount only the visible window
 *   with the exact `@tanstack/react-virtual` parameters `DiffView` uses.
 * - While the message is still streaming we only render the first
 *   `DIFF_MAX_PREVIEW_ROWS` rows. The tail is still growing and every token
 *   would otherwise re-mount thousands of rows; the final render (streaming
 *   off) virtualizes the complete block instead.
 *
 * Visual contract is intentionally aligned with DiffView so the message
 * stream looks coherent regardless of which path produced the diff.
 */
// Modified by the Kwork project.

import { useMemo, useRef } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';

import { cn } from '@/lib/utils';
import {
  DIFF_MAX_PREVIEW_ROWS,
  DIFF_VIRTUALIZE_THRESHOLD,
} from '@/lib/agent-actions/diffStats';
import {
  DIFF_VIRTUAL_OVERSCAN_ROWS,
  DIFF_VIRTUAL_ROW_HEIGHT_PX,
} from './DiffView';

interface MarkdownDiffBlockProps {
  /** The raw text contents of a ```diff fenced code block. */
  raw: string;
  /**
   * 流式消息:模型还在往外吐 diff。只渲染前 DIFF_MAX_PREVIEW_ROWS 行,
   * 其余等流结束的终版渲染再整段虚拟化,避免每个 token 重挂大量行。
   */
  streaming?: boolean;
}

interface DiffLine {
  type: 'add' | 'del' | 'ctx';
  text: string;
  lineNum: number;
}

/**
 * Parse pre-prefixed diff text into typed rows.
 * `+++` / `---` / `@@` hunk headers stay as `ctx` so they render in the
 * default text color (no red/green bleed onto file headers).
 *
 * `maxLines` caps parsing itself (not just rendering) while streaming: the
 * ignored tail can be arbitrarily long and has no display value until the
 * fence stops growing.
 */
function parseDiffText(raw: string, maxLines?: number): DiffLine[] {
  // Trim leading/trailing blank lines so the block doesn't open or close on
  // an empty row — matches how fenced code blocks are usually authored.
  const allLines = raw.replace(/^\n+|\n+$/g, '').split('\n');
  const lines =
    maxLines != null && allLines.length > maxLines
      ? allLines.slice(0, maxLines)
      : allLines;
  let lineNum = 1;
  return lines.map((line) => {
    let type: DiffLine['type'] = 'ctx';
    let text = line;
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) {
      // diff hunk / file headers — keep raw, render as ctx (no color)
      type = 'ctx';
    } else if (line.startsWith('+')) {
      type = 'add';
      // Drop the leading '+' and the conventional single space after it.
      text = line.slice(1).replace(/^ /, '');
    } else if (line.startsWith('-')) {
      type = 'del';
      text = line.slice(1).replace(/^ /, '');
    }
    return { type, text, lineNum: lineNum++ };
  });
}

function DiffLineRow({ line, gutterWidth }: { line: DiffLine; gutterWidth: number }) {
  return (
    <div
      className={cn(
        'flex min-h-[20px]',
        line.type === 'del' && 'bg-[var(--diff-del-bg)]',
        line.type === 'add' && 'bg-[var(--diff-add-bg)]',
      )}
    >
      {/* Line-number gutter */}
      <span
        className="shrink-0 select-none px-2 text-right text-[var(--diff-line-num)]"
        style={{ minWidth: `${gutterWidth + 3}ch` }}
      >
        {line.lineNum}
      </span>
      {/* Symbol column (+ / - / space) */}
      <span
        className={cn(
          'shrink-0 w-4 select-none text-center',
          line.type === 'del' && 'text-[var(--diff-del-fg)]',
          line.type === 'add' && 'text-[var(--diff-add-fg)]',
        )}
      >
        {line.type === 'del' ? '-' : line.type === 'add' ? '+' : ' '}
      </span>
      {/* Content column */}
      <span
        className={cn(
          'flex-1 whitespace-pre pr-3',
          line.type === 'del' && 'text-[var(--diff-del-fg)]',
          line.type === 'add' && 'text-[var(--diff-add-fg)]',
        )}
      >
        {line.text}
      </span>
    </div>
  );
}

export function MarkdownDiffBlock({ raw, streaming = false }: MarkdownDiffBlockProps) {
  const parentRef = useRef<HTMLDivElement | null>(null);
  const lines = useMemo(
    () => parseDiffText(raw, streaming ? DIFF_MAX_PREVIEW_ROWS : undefined),
    [raw, streaming],
  );

  const maxLineNum = lines.length > 0 ? lines[lines.length - 1].lineNum : 0;
  const gutterWidth = String(maxLineNum).length;
  // Virtual rows are absolutely positioned and therefore do not contribute to
  // the pre's intrinsic width; reserve the longest row explicitly (same trick
  // as DiffView) so horizontal scrolling and full-row backgrounds survive.
  const minWidthCh = useMemo(() => {
    let longest = 0;
    for (const line of lines) {
      if (line.text.length > longest) longest = line.text.length;
    }
    return Math.max(1, longest + gutterWidth + 7);
  }, [gutterWidth, lines]);
  const virtualized = lines.length > DIFF_VIRTUALIZE_THRESHOLD;
  const virtualizer = useVirtualizer({
    count: lines.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => DIFF_VIRTUAL_ROW_HEIGHT_PX,
    overscan: DIFF_VIRTUAL_OVERSCAN_ROWS,
    getItemKey: (index) => {
      const line = lines[index];
      return `${line.type}-${line.lineNum}-${index}`;
    },
  });

  // diff-hscroll + pre 的 `w-max min-w-full` 与 DiffView 同一套横滚契约:
  // 滚动条常显 + 行宽取最长行,长行滚出去以后红/绿底色不断。
  const containerClass = cn(
    'diff-hscroll my-3 overflow-x-auto rounded-[12px]',
    'border border-[var(--msg-code-block-border)]',
    'bg-[var(--msg-code-block-bg)]',
  );
  const preClass =
    'm-0 w-max min-w-full p-0 text-[length:calc(var(--app-code-font-size)_-_1px)] leading-[1.5] font-mono';

  if (virtualized) {
    return (
      <div ref={parentRef} data-diff-virtualized="true" className={cn(containerClass, 'overflow-y-auto max-h-[60vh]')}>
        <pre
          className={cn('relative', preClass)}
          data-diff-row-count={lines.length}
          style={{ height: virtualizer.getTotalSize(), minWidth: `${minWidthCh}ch` }}
        >
          {virtualizer.getVirtualItems().map((item) => (
            <div
              key={item.key}
              data-index={item.index}
              ref={virtualizer.measureElement}
              className="absolute left-0 top-0 w-full overflow-visible"
              style={{ transform: `translateY(${item.start}px)` }}
            >
              <DiffLineRow line={lines[item.index]} gutterWidth={gutterWidth} />
            </div>
          ))}
        </pre>
      </div>
    );
  }

  return (
    <div className={containerClass}>
      <pre className={preClass} data-diff-row-count={lines.length}>
        {lines.map((line) => (
          <DiffLineRow key={`${line.type}-${line.lineNum}`} line={line} gutterWidth={gutterWidth} />
        ))}
      </pre>
    </div>
  );
}
