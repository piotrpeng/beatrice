// 可排序的网格表。用量三张表、合规两张表、日志文件表、概览节点表共用。
import { KeyboardEvent, ReactNode, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { EmptyState, Section } from "../../components/ui";

export type Col<T> = {
  key: string;
  label: ReactNode;
  /** grid-template-columns 里这一列的宽度，如 "1.4fr" / "90px" */
  w: string;
  align?: "r";
  /** 给了就能点表头排序；返回数字或字符串 */
  sort?: (row: T) => number | string;
  render: (row: T) => ReactNode;
};

export function DataGrid<T>({
  title,
  desc,
  actions,
  cols,
  rows,
  rowKey,
  empty,
  loading,
  defaultSort,
  rowTo,
  onRowClick,
  rowClass,
  spanRest,
  bare,
  minWidth = 640,
  pageSize = 100,
}: {
  title?: ReactNode;
  /** 标题下一行灰字说明 */
  desc?: ReactNode;
  /** 标题右侧的操作 */
  actions?: ReactNode;
  cols: Col<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  empty: ReactNode;
  loading?: boolean;
  defaultSort?: { key: string; dir: "asc" | "desc" };
  rowTo?: (row: T) => string;
  onRowClick?: (row: T) => void;
  rowClass?: (row: T) => string;
  /** 某行只想显示前 from 格 + 一整格说明（如离线节点的报错）时，when 返回说明内容 */
  spanRest?: { from: number; when: (row: T) => ReactNode | null };
  /** 放在别的区块里时不再套标题和卡片，只出表格 */
  bare?: boolean;
  minWidth?: number;
  pageSize?: number;
}) {
  const [sort, setSort] = useState(defaultSort);
  const [all, setAll] = useState(false);
  const sorted = useMemo(() => {
    const col = cols.find((c) => c.key === sort?.key);
    if (!col?.sort || !sort) return rows;
    const f = col.sort;
    const sign = sort.dir === "asc" ? 1 : -1;
    return [...rows].sort((a, b) => {
      const x = f(a);
      const y = f(b);
      return sign * (typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), "zh-CN"));
    });
  }, [rows, cols, sort]);
  const shown = all ? sorted : sorted.slice(0, pageSize);
  const template = { gridTemplateColumns: cols.map((c) => c.w).join(" "), minWidth };
  const toggle = (c: Col<T>) => {
    if (!c.sort) return;
    setSort((s) => (s?.key === c.key ? { key: c.key, dir: s.dir === "desc" ? "asc" : "desc" } : { key: c.key, dir: typeof c.sort?.(rows[0] as T) === "string" ? "asc" : "desc" }));
  };

  const body = (
    <>
      {loading ? (
        <EmptyState loading />
      ) : rows.length === 0 ? (
        <EmptyState>{empty}</EmptyState>
      ) : (
        <>
          <div className="gr th" style={template}>
            {cols.map((c) => (
              <span
                key={c.key}
                className={`${c.align === "r" ? "r " : ""}${c.sort ? "sortable" : ""}`}
                onClick={() => toggle(c)}
                aria-sort={sort?.key === c.key ? (sort.dir === "asc" ? "ascending" : "descending") : undefined}
              >
                {c.label}
                {sort?.key === c.key && <i className="sort-mark">{sort.dir === "asc" ? "↑" : "↓"}</i>}
              </span>
            ))}
          </div>
          {shown.map((row) => {
            const rest = spanRest?.when(row) ?? null;
            const inner =
              rest !== null && spanRest ? (
                <>
                  {cols.slice(0, spanRest.from).map((c) => (
                    <Cell key={c.key} col={c} row={row} />
                  ))}
                  <span className="c" style={{ gridColumn: `${spanRest.from + 1} / -1` }}>
                    {rest}
                  </span>
                </>
              ) : (
                cols.map((c) => <Cell key={c.key} col={c} row={row} />)
              );
            const cls = `gr${rowTo || onRowClick ? " clickable" : ""}${rowClass ? " " + rowClass(row) : ""}`;
            if (rowTo)
              return (
                <Link key={rowKey(row)} className={cls} style={template} to={rowTo(row)}>
                  {inner}
                </Link>
              );
            if (onRowClick) {
              const onKey = (e: KeyboardEvent) => e.key === "Enter" && onRowClick(row);
              return (
                <div key={rowKey(row)} className={cls} style={template} role="button" tabIndex={0} onClick={() => onRowClick(row)} onKeyDown={onKey}>
                  {inner}
                </div>
              );
            }
            return (
              <div key={rowKey(row)} className={cls} style={template}>
                {inner}
              </div>
            );
          })}
          {!all && sorted.length > pageSize && (
            <div className="grid-more">
              <button type="button" className="quiet" onClick={() => setAll(true)}>
                已显示 {pageSize} / {sorted.length} 行，显示全部
              </button>
            </div>
          )}
        </>
      )}
    </>
  );
  const table = <div className="grid ins-grid">{body}</div>;
  if (bare) return table;
  return (
    <Section title={title} desc={desc} actions={actions} flush>
      {table}
    </Section>
  );
}

function Cell<T>({ col, row }: { col: Col<T>; row: T }) {
  return <>{col.render(row)}</>;
}
