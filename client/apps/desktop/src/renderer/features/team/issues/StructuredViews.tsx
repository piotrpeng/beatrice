/**
 * 附件预览里的两种结构化视图（照 Multica table-preview / structured-tree）：
 * - `CsvTable`：CSV / TSV 画成表格，表头固定、点表头排序（升序 → 降序 → 文件顺序），左边行号保留文件里的位置；
 *   行很多时一页一页往下加（Multica 用行虚拟化，这里不引入表格库，按页渲染）。
 * - `JsonTree`：JSON 画成可折叠的树，折叠的节点在行尾预览前几项；根节点总是展开，对象根再多展开一层。
 */
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronRight } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Virtuoso } from 'react-virtuoso';

import { compareCells } from '@/lib/compareCells';
import { cn } from '@/lib/utils';
import { Collapse } from '@/components/ui/collapse';
import { CHEVRON_MOTION } from '../components/motion';

export { compareCells };

const PAGE_SIZE = 200;
/** 预览里最多画这么多列；其余在表尾写「还有 N 列未显示」 */
export const CSV_MAX_COLUMNS = 100;
/** 列数超过这个值就按行虚拟化：宽表每行几十个单元格，200 行一次画满会卡主线程 */
export const CSV_VIRTUALIZE_COLUMNS = 24;
/** 虚拟化时一行的高度（py-1.5 + text-sm），量到真实高度前用它估滚动条 */
const CSV_ROW_HEIGHT = 33;

// ---- CSV ----

export type CellDelimiter = ',' | ';' | '\t';

/** 先找符合字段边界的引号，再比逻辑首行的列数。 */
export function sniffDelimiter(text: string): CellDelimiter {
  let best: CellDelimiter = ',';
  let bestCount = 0;
  let bestQuoted = false;
  for (const candidate of [',', ';', '\t'] as const) {
    let quoted = false;
    const count = parseDelimited(text, candidate, 1, () => { quoted = true; })[0]?.length ?? 0;
    const hasDelimitedQuote = quoted && count > 1;
    if ((hasDelimitedQuote && !bestQuoted) || (hasDelimitedQuote === bestQuoted && count > bestCount)) {
      best = candidate;
      bestCount = count;
      bestQuoted = hasDelimitedQuote;
    }
  }
  return best;
}

/**
 * RFC 4180 加常见的宽容：引号只在字段开头有意义，`""` 是引号本身，带引号的字段里可以有分隔符和换行，CRLF / LF / CR 都结束一行；
 * 严格解析器会拒绝的（引号后还有字、引号没闭合）照文本留下——预览显示文件里有什么，不拒绝。
 */
export function parseDelimited(text: string, delimiter: CellDelimiter, maxRecords = Infinity, onQuotedField?: () => void): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const endField = () => {
    record.push(field);
    field = '';
  };
  const endRecord = () => {
    endField();
    // 空行是行距，不是一行一个空单元格
    if (record.length > 1 || record[0] !== '') records.push(record);
    record = [];
  };
  while (i < text.length) {
    const char = text[i];
    if (char === '"' && field === '') {
      i += 1;
      while (i < text.length) {
        if (text[i] === '"') {
          if (text[i + 1] === '"') {
            field += '"';
            i += 2;
            continue;
          }
          i += 1;
          if (i === text.length || [delimiter, '\r', '\n'].includes(text[i])) onQuotedField?.();
          break;
        }
        field += text[i];
        i += 1;
      }
      continue;
    }
    if (char === delimiter) {
      endField();
      i += 1;
    } else if (char === '\r' || char === '\n') {
      endRecord();
      if (records.length >= maxRecords) return records;
      i += char === '\r' && text[i + 1] === '\n' ? 2 : 1;
    } else {
      field += char;
      i += 1;
    }
  }
  if (field !== '' || record.length > 0) endRecord();
  return records;
}

export function CsvTable({ text, delimiter }: { text: string; delimiter: ',' | '\t' }) {
  const { t } = useTranslation('teamIssues');
  const [sort, setSort] = useState<{ column: number; dir: 'asc' | 'desc' } | null>(null);
  const [shown, setShown] = useState(PAGE_SIZE);
  const table = useMemo(() => {
    const records = parseDelimited(text, delimiter === '\t' ? '\t' : sniffDelimiter(text));
    const columnCount = records.reduce((max, r) => Math.max(max, r.length), 0);
    const [header = [], ...rows] = records;
    // 不在这里给所有行补齐：几十万单元格的 CSV 一份就是 W*H 个空串，只补当前显示的页
    return { header, rows: rows.map((cells, position) => ({ cells, position })), columnCount };
  }, [text, delimiter]);
  const rows = useMemo(() => {
    if (!sort) return table.rows;
    const sign = sort.dir === 'asc' ? 1 : -1;
    return [...table.rows].sort((a, b) => {
      const x = a.cells[sort.column] ?? '';
      const y = b.cells[sort.column] ?? '';
      if (x === '' || y === '') return x === y ? 0 : x === '' ? 1 : -1;
      return sign * compareCells(x, y);
    });
  }, [table, sort]);
  // 最多画前 100 列，表尾写明还有多少没显示
  const visibleColumnCount = Math.min(table.columnCount, CSV_MAX_COLUMNS);
  const hiddenColumnCount = table.columnCount - visibleColumnCount;
  // 只对当前这一页（默认 200 行）补齐到可见列数
  const page = useMemo(() => {
    const fit = (cells: readonly string[]) =>
      cells.length >= visibleColumnCount
        ? cells.slice(0, visibleColumnCount)
        : [...cells, ...Array<string>(visibleColumnCount - cells.length).fill('')];
    return { header: fit(table.header), rows: rows.slice(0, shown).map((row) => ({ ...row, cells: fit(row.cells) })) };
  }, [table.header, rows, shown, visibleColumnCount]);
  // 点同一列：升序 → 降序 → 回到文件顺序
  const toggle = (column: number) =>
    setSort((s) => (s?.column !== column ? { column, dir: 'asc' } : s.dir === 'asc' ? { column, dir: 'desc' } : null));
  // 列多时用行虚拟化：宽表一次画满 200 行会把主线程占满（和任务列表一样用仓库里的 Virtuoso）
  const virtual = visibleColumnCount > CSV_VIRTUALIZE_COLUMNS;
  const headerCells = page.header.map((title, column) => {
    const dir = sort?.column === column ? sort.dir : null;
    const Icon = dir === 'asc' ? ArrowUp : dir === 'desc' ? ArrowDown : ArrowUpDown;
    return (
      <th key={column} className="sticky top-0 z-10 border-b border-[var(--border-default)] bg-[var(--surface)] px-0 py-0 text-left" aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none'}>
        <button type="button" className="group/sort flex w-full min-w-[72px] max-w-[320px] items-center gap-1 px-3 py-2 text-xs font-medium" onClick={() => toggle(column)}>
          <span className="truncate" title={title}>
            {title}
          </span>
          <Icon className={cn('h-3.5 w-3.5 shrink-0', dir ? 'text-[var(--text-primary)]' : 'text-[var(--text-tertiary)] opacity-0 group-hover/sort:opacity-100')} />
        </button>
      </th>
    );
  });
  const rowNumber = (row: { position: number }) => row.position + 1;
  const cellClass = 'max-w-[320px] truncate border-b border-[var(--border-default)] px-3 py-1.5';

  return (
    <div className="flex h-full flex-col" data-preview-table>
      {virtual ? (
        // 宽表：表头固定，表体每一行交给 Virtuoso，只挂视野里的行
        <div className="min-h-0 flex-1 overflow-x-auto">
          <div className="flex h-full min-h-0 flex-col" style={{ minWidth: 48 + visibleColumnCount * 120 }}>
            <table className="w-full shrink-0 table-fixed border-separate border-spacing-0 text-sm">
              <colgroup>
                <col style={{ width: 48 }} />
                {page.header.map((_title, column) => (
                  <col key={column} style={{ width: 120 }} />
                ))}
              </colgroup>
              <thead>
                <tr>
                  <th className="sticky left-0 top-0 z-20 w-12 border-b border-[var(--border-default)] bg-[var(--surface)] px-3 py-2 text-right text-xs font-medium text-[var(--text-tertiary)]">#</th>
                  {headerCells}
                </tr>
              </thead>
            </table>
            <div className="min-h-0 flex-1">
              <Virtuoso
                style={{ height: '100%' }}
                data={page.rows}
                computeItemKey={(_index, row) => row.position}
                defaultItemHeight={CSV_ROW_HEIGHT}
                increaseViewportBy={{ top: 400, bottom: 400 }}
                itemContent={(_index, row) => (
                  <table className="w-full table-fixed border-separate border-spacing-0 text-sm">
                    <colgroup>
                      <col style={{ width: 48 }} />
                      {row.cells.map((_cell, column) => (
                        <col key={column} style={{ width: 120 }} />
                      ))}
                    </colgroup>
                    <tbody>
                      <tr className="hover:bg-[var(--surface-hover-soft)]">
                        <td className="sticky left-0 w-12 border-b border-[var(--border-default)] bg-[var(--surface)] px-3 py-1.5 text-right text-xs tabular-nums text-[var(--text-tertiary)]">{rowNumber(row)}</td>
                        {row.cells.map((cell, column) => (
                          <td key={column} className={cellClass} title={cell}>
                            {cell}
                          </td>
                        ))}
                      </tr>
                    </tbody>
                  </table>
                )}
              />
            </div>
          </div>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto">
          <table className="min-w-full border-separate border-spacing-0 text-sm">
            <thead>
              <tr>
                <th className="sticky left-0 top-0 z-20 w-12 border-b border-[var(--border-default)] bg-[var(--surface)] px-3 py-2 text-right text-xs font-medium text-[var(--text-tertiary)]">#</th>
                {headerCells}
              </tr>
            </thead>
            <tbody>
              {page.rows.map((row) => (
                <tr key={row.position} className="hover:bg-[var(--surface-hover-soft)]">
                  <td className="sticky left-0 border-b border-[var(--border-default)] bg-[var(--surface)] px-3 py-1.5 text-right text-xs tabular-nums text-[var(--text-tertiary)]">{rowNumber(row)}</td>
                  {row.cells.map((cell, column) => (
                    <td key={column} className={cellClass} title={cell}>
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {table.rows.length === 0 && <p className="px-4 py-6 text-center text-sm text-[var(--text-tertiary)]">{t('attachment.tableEmpty')}</p>}
        </div>
      )}
      {virtual && table.rows.length === 0 && <p className="px-4 py-6 text-center text-sm text-[var(--text-tertiary)]">{t('attachment.tableEmpty')}</p>}
      {rows.length > shown && (
        <div className="flex justify-center py-3">
          <button type="button" className="rounded-md px-3 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]" onClick={() => setShown((n) => n + PAGE_SIZE)}>
            {t('attachment.showMore', { count: rows.length - shown })}
          </button>
        </div>
      )}
      <p className="shrink-0 border-t border-[var(--border-default)] px-4 py-1.5 text-xs tabular-nums text-[var(--text-tertiary)]">
        {t('attachment.tableRows', { count: table.rows.length })} · {t('attachment.tableColumns', { count: table.columnCount })}
        {hiddenColumnCount > 0 && (
          <span data-preview-hidden-columns> · {t('attachment.tableHiddenColumns', { count: hiddenColumnCount })}</span>
        )}
      </p>
    </div>
  );
}

// ---- JSON ----

const TREE_PAGE = 100;
const AUTO_OPEN_LIMIT = 50;
const PREVIEW_BUDGET = 80;

type Container = Record<string, unknown> | unknown[];

const isContainer = (v: unknown): v is Container => typeof v === 'object' && v !== null;
const containerLength = (v: Container) => (Array.isArray(v) ? v.length : Object.keys(v).length);
/** 惰性遍历：折叠预览 / 大数组只取前面几项，不先 map 出一整份 entries。 */
function* entriesOf(v: Container): Generator<[string, unknown]> {
  if (Array.isArray(v)) {
    for (let index = 0; index < v.length; index++) yield [String(index), v[index]];
    return;
  }
  for (const key in v) {
    if (Object.prototype.hasOwnProperty.call(v, key)) yield [key, v[key]];
  }
}
// 光秃秃读着有歧义的键（空、带空格、标点）加引号，和浏览器控制台一样
const formatKey = (key: string) => (/^[\p{L}\p{N}_$-]+$/u.test(key) ? key : JSON.stringify(key));
const primitiveText = (v: unknown) => (typeof v === 'string' ? JSON.stringify(v) : String(v));
const primitiveClass = (v: unknown) =>
  typeof v === 'string' ? 'text-[var(--diff-add-fg)]' : typeof v === 'number' ? 'text-[var(--msg-link)]' : 'text-[var(--warning-fg)]';

/** 折叠时行尾的预览：`{ id: 1, name: "a", … }`，嵌套的容器缩成 `{…}` / `[…]` */
export function previewOf(value: Container): string {
  const isArray = Array.isArray(value);
  const parts: string[] = [];
  let used = 0;
  let truncated = false;
  for (const [key, item] of entriesOf(value)) {
    const shown = isContainer(item) ? (Array.isArray(item) ? '[…]' : '{…}') : primitiveText(item);
    const part = isArray ? shown : `${formatKey(key)}: ${shown}`;
    if (parts.length > 0 && used + part.length > PREVIEW_BUDGET) {
      truncated = true;
      break;
    }
    parts.push(part);
    used += part.length + 2;
  }
  const body = parts.join(', ') + (truncated ? ', …' : '');
  return isArray ? `[${body}]` : `{ ${body} }`;
}

export function JsonTree({ text }: { text: string }) {
  const { t } = useTranslation('teamIssues');
  const parsed = useMemo<{ ok: true; value: unknown } | { ok: false }>(() => {
    try {
      return { ok: true, value: JSON.parse(text) };
    } catch {
      return { ok: false };
    }
  }, [text]);
  // 解析不了照原文显示，不拒绝
  if (!parsed.ok)
    return (
      <div data-preview-text>
        <p className="border-b border-[var(--border-default)] px-5 py-2 text-xs text-[var(--text-tertiary)]">{t('attachment.structuredParseFailed')}</p>
        <pre className="whitespace-pre-wrap break-words px-5 py-4 font-mono text-[length:var(--app-code-font-size)] leading-[1.5]">{text}</pre>
      </div>
    );
  const { value } = parsed;
  return (
    <div className="px-4 py-3 font-mono text-[length:var(--app-code-font-size)] leading-6" data-preview-tree>
      {isContainer(value) ? <Children value={value} depth={1} parentIsArray={Array.isArray(value)} /> : <Primitive value={value} />}
    </div>
  );
}

function Children({ value, depth, parentIsArray }: { value: Container; depth: number; parentIsArray: boolean }) {
  const { t } = useTranslation('teamIssues');
  const isArray = Array.isArray(value);
  const objectEntries = isArray ? [] : Object.entries(value);
  const count = isArray ? value.length : objectEntries.length;
  const [shown, setShown] = useState(TREE_PAGE);
  const remaining = count - shown;
  const rows = [];
  for (let index = 0; index < Math.min(count, shown); index++) {
    const key = isArray ? String(index) : objectEntries[index][0];
    const item = isArray ? value[index] : objectEntries[index][1];
    rows.push(<Node key={key} name={key} value={item} depth={depth} parentIsArray={parentIsArray} />);
  }
  return (
    <ul className={cn(depth > 1 && 'ml-[7px] border-l border-[var(--border-default)] pl-3')}>
      {rows}
      {remaining > 0 && (
        <li>
          <button type="button" className="ml-5 rounded-sm px-1 text-[var(--text-tertiary)] hover:text-[var(--text-primary)]" onClick={() => setShown((n) => n + TREE_PAGE)}>
            {t('attachment.showMore', { count: remaining })}
          </button>
        </li>
      )}
    </ul>
  );
}

function Node({ name, value, depth, parentIsArray }: { name: string; value: unknown; depth: number; parentIsArray: boolean }) {
  const label = <span className={parentIsArray ? 'text-[var(--text-tertiary)]' : 'text-[var(--text-primary)]'}>{parentIsArray ? name : formatKey(name)}</span>;
  if (!isContainer(value))
    return (
      <li className="flex min-w-0 gap-1 pl-5">
        <span className="shrink-0">
          {label}
          <span className="text-[var(--text-tertiary)]">:</span>
        </span>
        <Primitive value={value} />
      </li>
    );
  return <ContainerNode label={label} value={value} depth={depth} defaultOpen={depth === 1 && !parentIsArray && containerLength(value) <= AUTO_OPEN_LIMIT} />;
}

function ContainerNode({ label, value, depth, defaultOpen }: { label: ReactNode; value: Container; depth: number; defaultOpen: boolean }) {
  const { t } = useTranslation('teamIssues');
  const isArray = Array.isArray(value);
  const count = isArray ? value.length : Object.keys(value).length;
  const [open, setOpen] = useState(defaultOpen);
  if (count === 0)
    return (
      <li className="pl-5">
        {label}
        <span className="text-[var(--text-tertiary)]">: {isArray ? '[]' : '{}'}</span>
      </li>
    );
  return (
    <li>
      <button type="button" aria-expanded={open} className="flex w-full min-w-0 items-center gap-1 rounded-sm text-left hover:bg-[var(--surface-hover-soft)]" onClick={() => setOpen((v) => !v)}>
        <ChevronRight className={cn('h-4 w-4 shrink-0 text-[var(--text-tertiary)]', CHEVRON_MOTION, open && 'rotate-90')} />
        <span className="shrink-0">
          {label}
          <span className="text-[var(--text-tertiary)]">:</span>
        </span>
        {open ? (
          <span className="shrink-0 text-[var(--text-tertiary)]">{isArray ? t('attachment.treeItems', { count }) : t('attachment.treeKeys', { count })}</span>
        ) : (
          <span className="min-w-0 truncate text-[var(--text-tertiary)]">{previewOf(value)}</span>
        )}
      </button>
      <Collapse open={open}>
        <Children value={value} depth={depth + 1} parentIsArray={isArray} />
      </Collapse>
    </li>
  );
}

function Primitive({ value }: { value: unknown }) {
  return <span className={cn('min-w-0 [overflow-wrap:anywhere]', primitiveClass(value))}>{primitiveText(value)}</span>;
}
