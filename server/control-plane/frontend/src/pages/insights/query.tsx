// 用量 / 合规 / 日志顶部共用的「查询条」：一条圆角条，里面是若干条件 chip。
// 条件放在 URL 里（可分享、刷新不丢），时间范围另外记在 localStorage，下次进来沿用。
import { ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { usePersistedState } from "../../components/ui";
import { addDaysISO, daysBetween, todayISO } from "./format";

export type RangeKey = "today" | "7" | "30" | "90" | "all" | "custom";
export type RangeState = { range: RangeKey; from: string; to: string };

export const RANGE_LABELS: Record<RangeKey, string> = {
  today: "今天",
  "7": "近 7 天",
  "30": "近 30 天",
  "90": "近 90 天",
  all: "全部时间",
  custom: "自定义",
};

const RANGE_KEYS = Object.keys(RANGE_LABELS) as RangeKey[];

/** 把时间条件换算成起止日期（本地日期，含两端）；all 时 start 为空、days 为 0。 */
export function resolveRange(r: RangeState): { start: string; end: string; days: number } {
  const today = todayISO();
  if (r.range === "all") return { start: "", end: today, days: 0 };
  if (r.range === "custom") {
    const a = r.from || r.to || today;
    const b = r.to || r.from || today;
    const [start, end] = a <= b ? [a, b] : [b, a];
    return { start, end, days: daysBetween(start, end) };
  }
  const n = r.range === "today" ? 1 : Number(r.range);
  return { start: addDaysISO(today, -(n - 1)), end: today, days: n };
}

export function rangeText(r: RangeState): string {
  if (r.range !== "custom") return RANGE_LABELS[r.range];
  const { start, end } = resolveRange(r);
  return start === end ? start : `${start} ~ ${end}`;
}

/** URL 查询参数的读写：patch 里值为空串 / undefined 表示删除该参数。 */
export function useUrlParams() {
  const [sp, setSp] = useSearchParams();
  const patch = useCallback(
    (next: Record<string, string | undefined>) =>
      setSp(
        (prev) => {
          const p = new URLSearchParams(prev);
          for (const [k, v] of Object.entries(next)) v ? p.set(k, v) : p.delete(k);
          return p;
        },
        { replace: true },
      ),
    [setSp],
  );
  return [sp, patch] as const;
}

/** 时间范围条件：URL 优先，其次上次选的，最后是页面默认值。 */
export function useRangeQuery(page: string, defaultRange: RangeKey, allowed: RangeKey[]) {
  const [sp, patch] = useUrlParams();
  const [saved, setSaved] = usePersistedState<RangeState>(`${page}.range`, { range: defaultRange, from: "", to: "" });
  const fromUrl = sp.get("range") as RangeKey | null;
  const valid = (k: string | null): k is RangeKey => !!k && RANGE_KEYS.includes(k as RangeKey) && allowed.includes(k as RangeKey);
  const state: RangeState = valid(fromUrl)
    ? { range: fromUrl, from: sp.get("from") || "", to: sp.get("to") || "" }
    : valid(saved.range)
      ? saved
      : { range: defaultRange, from: "", to: "" };
  const set = (next: RangeState) => {
    setSaved(next);
    patch({ range: next.range, from: next.range === "custom" ? next.from : undefined, to: next.range === "custom" ? next.to : undefined });
  };
  return [state, set] as const;
}

export function QueryBar({
  children,
  onClear,
  right,
}: {
  children: ReactNode;
  /** 有条件可清时传入；点「清除条件」调用。 */
  onClear?: () => void;
  right?: ReactNode;
}) {
  return (
    <div className="qbar">
      {children}
      {onClear && (
        <button type="button" className="qbar-clear" onClick={onClear}>
          清除条件
        </button>
      )}
      {right && <div className="qbar-right">{right}</div>}
    </div>
  );
}

/** 一个条件：未设时显示「+ 名称」，已设显示「名称：值 ×」。点击弹出选择面板。 */
export function Chip({
  label,
  value,
  onClear,
  children,
}: {
  label: string;
  value?: ReactNode;
  onClear?: () => void;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);
  const set = value !== undefined && value !== null && value !== "";
  return (
    <div className={`qchip${set ? " is-set" : ""}`} ref={ref}>
      <button type="button" className="qchip-btn" onClick={() => setOpen((o) => !o)}>
        {set ? (
          <>
            <span className="k">{label}</span>
            <span className="val">{value}</span>
          </>
        ) : (
          <span className="k">+ {label}</span>
        )}
      </button>
      {set && onClear && (
        <button type="button" className="qchip-x" aria-label={`清除${label}`} onClick={onClear}>
          ×
        </button>
      )}
      {open && <div className="inline-select-menu qchip-menu">{children(() => setOpen(false))}</div>}
    </div>
  );
}

export type PickOption = { value: string; label: ReactNode; hint?: ReactNode; group?: string; text?: string };

/** 面板里的选项列表；options 多时带搜索框。 */
export function OptionList({
  options,
  value,
  onPick,
  searchAt = 8,
  empty = "没有可选项",
}: {
  options: PickOption[];
  value?: string;
  onPick: (v: string) => void;
  searchAt?: number;
  empty?: string;
}) {
  const [q, setQ] = useState("");
  const needle = q.trim().toLowerCase();
  const shown = needle ? options.filter((o) => (o.text ?? (typeof o.label === "string" ? o.label : o.value)).toLowerCase().includes(needle)) : options;
  let lastGroup: string | undefined;
  return (
    <>
      {options.length >= searchAt && (
        <input className="qchip-search" autoFocus placeholder="搜索…" value={q} onChange={(e) => setQ(e.target.value)} />
      )}
      {shown.length === 0 && <div className="qchip-empty">{empty}</div>}
      {shown.map((o) => {
        const head = o.group && o.group !== lastGroup ? <div className="qchip-group">{o.group}</div> : null;
        lastGroup = o.group;
        return (
          <FragmentWith key={o.value} head={head}>
            <button type="button" className={o.value === value ? "on" : ""} onClick={() => onPick(o.value)}>
              <span>{o.label}</span>
              {o.hint && <small>{o.hint}</small>}
            </button>
          </FragmentWith>
        );
      })}
    </>
  );
}

function FragmentWith({ head, children }: { head: ReactNode; children: ReactNode }) {
  return (
    <>
      {head}
      {children}
    </>
  );
}

/** 时间条件 chip：预设 + 自定义起止日期。 */
export function RangeChip({
  state,
  onChange,
  ranges,
}: {
  state: RangeState;
  onChange: (s: RangeState) => void;
  ranges: RangeKey[];
}) {
  const presets = ranges.filter((k) => k !== "custom");
  return (
    <Chip label="时间" value={rangeText(state)}>
      {(close) => (
        <>
          <OptionList
            searchAt={99}
            options={presets.map((k) => ({ value: k, label: RANGE_LABELS[k] }))}
            value={state.range}
            onPick={(k) => {
              onChange({ range: k as RangeKey, from: "", to: "" });
              close();
            }}
          />
          {ranges.includes("custom") && <CustomRange state={state} onApply={(s) => { onChange(s); close(); }} />}
        </>
      )}
    </Chip>
  );
}

function CustomRange({ state, onApply }: { state: RangeState; onApply: (s: RangeState) => void }) {
  const cur = resolveRange(state);
  const [from, setFrom] = useState(state.range === "custom" ? cur.start : addDaysISO(todayISO(), -6));
  const [to, setTo] = useState(state.range === "custom" ? cur.end : todayISO());
  const bad = !from || !to || from > to;
  return (
    <div className="qchip-custom">
      <div className="qchip-group">自定义范围</div>
      <div className="row">
        <input type="date" value={from} max={to || todayISO()} onChange={(e) => setFrom(e.target.value)} />
        <span>至</span>
        <input type="date" value={to} min={from} max={todayISO()} onChange={(e) => setTo(e.target.value)} />
      </div>
      <button type="button" className="sm" disabled={bad} onClick={() => onApply({ range: "custom", from, to })}>
        应用
      </button>
    </div>
  );
}
