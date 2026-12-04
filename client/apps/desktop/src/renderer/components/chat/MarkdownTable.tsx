/**
 * MarkdownTable — GFM 表格的「展开」大窗（照 Multica rich-content/rich-table*.tsx）：
 * 表格右上角「展开」，大窗里点表头排序、筛选行、复制为 Markdown / CSV。
 * 单元格取 react-markdown 渲染出的元素，链接、提及、行内代码在大窗里和正文里表现一致。
 * 聊天（Solo）和团队空间的 MarkdownRenderer 共用。
 */
import { Check, Copy, Maximize2, Search, X } from 'lucide-react';
import {
  Children,
  isValidElement,
  useEffect,
  useMemo,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { compareCells } from '@/lib/compareCells';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

type ElementWithChildren = ReactElement<{ children?: ReactNode }>;

export interface TableModel {
  header: ReactNode[];
  rows: ReactNode[][];
  /** 每个单元格的纯文本，排序、筛选、复制都用它 */
  headerText: string[];
  rowText: string[][];
}

export function getTextContent(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(getTextContent).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return getTextContent(node.props.children);
  return '';
}

const elementsOf = (node: ReactNode) =>
  Children.toArray(node).filter((child): child is ElementWithChildren => isValidElement(child));

/** 读 react-markdown 交给 `table` 的 thead / tbody：每个 tr 的单元格元素 */
export function readTableModel(children: ReactNode): TableModel {
  let header: ReactNode[] = [];
  const rows: ReactNode[][] = [];
  for (const section of elementsOf(children)) {
    for (const row of elementsOf(section.props.children)) {
      const cells = elementsOf(row.props.children).map((cell) => cell.props.children);
      if (section.type === 'thead') header = cells;
      else rows.push(cells);
    }
  }
  const text = (cells: ReactNode[]) => cells.map((c) => getTextContent(c).replace(/\s*\n\s*/g, ' ').trim());
  return { header, rows, headerText: text(header), rowText: rows.map(text) };
}

const csvField = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

export function tableToCsv(header: string[], rows: string[][]): string {
  return [header, ...rows].map((row) => row.map(csvField).join(',')).join('\n');
}

// ponytail: Markdown 由单元格纯文本重建（行内格式不保留）；要原样源码再把 node.position 接到渲染前的正文
export function tableToMarkdown(header: string[], rows: string[][]): string {
  const cell = (v: string) => v.replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
  const line = (row: string[]) => `| ${header.map((_, i) => cell(row[i] ?? '')).join(' | ')} |`;
  return [line(header), `| ${header.map(() => '---').join(' | ')} |`, ...rows.map(line)].join('\n');
}

type Sort = { column: number; dir: 'asc' | 'desc' } | null;

/** 按列排序（空单元格永远排最后），不改原数组 */
export function sortRowIndexes(rowText: string[][], sort: Sort): number[] {
  const order = rowText.map((_, i) => i);
  if (!sort) return order;
  const sign = sort.dir === 'asc' ? 1 : -1;
  return order.sort((a, b) => {
    const x = rowText[a][sort.column] ?? '';
    const y = rowText[b][sort.column] ?? '';
    if (x === '' || y === '') return x === y ? 0 : x === '' ? 1 : -1;
    return sign * compareCells(x, y) || a - b;
  });
}

function TableDialog({ model, onClose }: { model: TableModel; onClose: () => void }) {
  const { t } = useTranslation();
  const [sort, setSort] = useState<Sort>(null);
  const [filter, setFilter] = useState('');
  const [copied, setCopied] = useState<'markdown' | 'csv' | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  const shown = useMemo(() => {
    const needle = filter.trim().toLocaleLowerCase();
    return sortRowIndexes(model.rowText, sort).filter(
      (i) => !needle || model.rowText[i].some((v) => v.toLocaleLowerCase().includes(needle)),
    );
  }, [model, sort, filter]);

  const copy = async (kind: 'markdown' | 'csv') => {
    const text = (kind === 'csv' ? tableToCsv : tableToMarkdown)(model.headerText, model.rowText);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(kind);
      setTimeout(() => setCopied((c) => (c === kind ? null : c)), 2000);
    } catch {
      toast.error(t('chat.media.copyFailed'));
    }
  };

  const toggleSort = (column: number) =>
    setSort((s) =>
      s?.column !== column ? { column, dir: 'asc' } : s.dir === 'asc' ? { column, dir: 'desc' } : null,
    );

  const btn =
    'inline-flex h-7 items-center gap-1 rounded-md border border-[var(--msg-code-block-border)] px-2 text-12 hover:bg-[var(--cmd-palette-item-hover)]';
  const cellCls = 'border border-[var(--msg-table-border)] px-3 py-2 align-top break-words [overflow-wrap:anywhere]';

  return createPortal(
    <div
      className="fixed inset-0 z-[9999] flex items-center justify-center bg-[var(--overlay-lightbox)]"
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        role="dialog"
        aria-label={t('chat.markdownTable.title')}
        className="flex h-[min(85vh,56rem)] w-[min(72rem,calc(100vw-4rem))] flex-col overflow-hidden rounded-xl border border-[var(--msg-code-block-border)] bg-background text-14 shadow-[var(--shadow-menu)]"
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-[var(--msg-code-block-border)] py-2 pl-4 pr-2">
          <h2 className="mr-auto text-14 font-medium">{t('chat.markdownTable.title')}</h2>
          <div className="relative w-56 shrink-0">
            <Search aria-hidden className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--msg-tool-text)]" />
            <input
              type="text"
              role="searchbox"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              aria-label={t('chat.markdownTable.filter')}
              placeholder={t('chat.markdownTable.filter')}
              className="h-7 w-full rounded-md border border-[var(--msg-code-block-border)] bg-transparent pl-7 pr-7 text-12 outline-none focus:border-[var(--msg-tool-text)]"
            />
            {filter ? (
              <button
                type="button"
                aria-label={t('chat.markdownTable.clearFilter')}
                onClick={() => setFilter('')}
                className="absolute right-1 top-1/2 -translate-y-1/2 rounded p-0.5 text-[var(--msg-tool-text)]"
              >
                <X className="h-3 w-3" />
              </button>
            ) : null}
          </div>
          <button type="button" className={btn} onClick={() => void copy('markdown')}>
            {copied === 'markdown' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            {t('chat.markdownTable.copyMarkdown')}
          </button>
          <button type="button" className={btn} onClick={() => void copy('csv')}>
            {copied === 'csv' ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            {t('chat.markdownTable.copyCsv')}
          </button>
          <button type="button" aria-label={t('chat.markdownTable.close')} className={cn(btn, 'w-7 justify-center border-transparent px-0')} onClick={onClose}>
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto">
          <table className="w-full border-collapse" data-testid="markdown-table-expanded">
            <thead className="sticky top-0 z-10">
              <tr>
                <th className={cn(cellCls, 'w-12 bg-[var(--msg-table-header-bg)] text-right font-medium')}>#</th>
                {model.headerText.map((title, c) => (
                  <th
                    key={c}
                    aria-sort={sort?.column === c ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
                    className={cn(cellCls, 'bg-[var(--msg-table-header-bg)] p-0 text-left font-medium')}
                  >
                    <button
                      type="button"
                      onClick={() => toggleSort(c)}
                      className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left font-medium hover:bg-[var(--cmd-palette-item-hover)]"
                    >
                      <span>{model.header[c]}</span>
                      <span aria-hidden className="text-[var(--msg-tool-text)]">
                        {sort?.column === c ? (sort.dir === 'asc' ? '↑' : '↓') : ''}
                      </span>
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map((i) => (
                <tr key={i}>
                  <td className={cn(cellCls, 'text-right tabular-nums text-[var(--msg-tool-text)]')}>{i + 1}</td>
                  {model.headerText.map((_, c) => (
                    <td key={c} className={cellCls}>{model.rows[i][c]}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {shown.length === 0 ? (
            <p className="py-8 text-center text-13 text-[var(--msg-tool-text)]">{t('chat.markdownTable.noMatches')}</p>
          ) : null}
        </div>
        <p className="shrink-0 border-t border-[var(--msg-code-block-border)] px-4 py-1.5 text-12 tabular-nums text-[var(--msg-tool-text)]">
          {filter && shown.length !== model.rows.length ? `${shown.length} / ` : null}
          {t('chat.markdownTable.rows', { count: model.rows.length })}
          {' · '}
          {t('chat.markdownTable.columns', { count: model.headerText.length })}
        </p>
      </div>
    </div>,
    document.body,
  );
}

/** CopyAsImageBlock 工具栏里的「展开」按钮 + 大窗 */
export function TableExpand({ children, buttonClass }: { children: ReactNode; buttonClass: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const model = useMemo(() => readTableModel(children), [children]);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={t('chat.markdownTable.expand')}
        title={t('chat.markdownTable.expand')}
        className={buttonClass}
      >
        <Maximize2 className="h-3.5 w-3.5" />
      </button>
      {open ? <TableDialog model={model} onClose={() => setOpen(false)} /> : null}
    </>
  );
}
