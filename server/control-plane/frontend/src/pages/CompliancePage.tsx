/**
 * 合规审查页 —— 谁被引擎侧的安全策略拦下过。
 *
 * 只观测，不做任何处置。上半是按人聚合的汇总，下半是命中明细：一个人连触发十几次的时候，
 * 流水账会把其他人挤出屏幕，所以先按人汇总；点汇总里的一行，明细只看该账号（查询条的「账号」同步）。
 *
 * 命中来自两条下行流（cc-mgr 与 codex app-server），逐节点存在各自的库里，
 * 由控制面扇出汇总（某个节点离线只会在页面上提示，其余节点的记录照常显示）。明细必须显示引擎：两侧的分类取值空间不通用，codex 那侧
 * 协议还不带模型名，不标引擎就读不懂那一行。
 *
 * 服务端只认「最近 N 天」滚动窗口，自定义起止日期在前端按本地日期再筛一遍。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useAdminEvents } from "../adminEvents";
import { rpc } from "../api";
import { useAuth } from "../auth";
import { AccountLabel, accountText, useAccountIndex } from "../components/AccountLabel";
import { Copyable, ErrorBar, PageBody, PageHeader, RelTime, Section } from "../components/ui";
import { IconRefresh, IconShield } from "../icons";
import "../styles/insights.css";
import { DataGrid, type Col } from "./insights/DataGrid";
import { Expand } from "./insights/Expand";
import { addDaysISO, daysBetween, engineLabel, errText, todayISO } from "./insights/format";
import { Chip, OptionList, QueryBar, RangeChip, resolveRange, useRangeQuery, useUrlParams, type RangeKey } from "./insights/query";

type Hit = {
  id: string;
  operator: string;
  node: string;
  session_id: string;
  engine: string;
  category: string;
  explanation: string;
  model: string;
  created_at: string;
};

type Row = { operator: string; operator_id: string; total_hits: number; recent_hits: number; last_hit_at: string };

type Overview = {
  days: number;
  per_operator: Row[];
  hits: Hit[];
  failures: { node_id: string; name: string; error: string }[];
};

const RANGES: RangeKey[] = ["7", "30", "90", "all", "custom"];

const localDay = (iso: string) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/** 命中热力格：账号 × 日期，颜色越深当天命中越多；上面一排按分类归好的胶囊。看得出是个别人反复命中，还是大面积出现。 */
function HitMap({ hits, start, end, account, onPick, nameOf }: { hits: Hit[]; start: string; end: string; account: string; onPick: (op: string) => void; nameOf: (op: string) => string }) {
  const last = end > todayISO() ? todayISO() : end;
  const span = Math.min(31, Math.max(1, daysBetween(start, last)));
  const days = Array.from({ length: span }, (_, i) => addDaysISO(last, i - span + 1));
  const byOp = new Map<string, Map<string, number>>();
  const cats = new Map<string, number>();
  for (const h of hits) {
    const d = localDay(h.created_at);
    cats.set(h.category || "未分类", (cats.get(h.category || "未分类") || 0) + 1);
    if (!d || d < days[0]) continue;
    const m = byOp.get(h.operator) || new Map<string, number>();
    m.set(d, (m.get(d) || 0) + 1);
    byOp.set(h.operator, m);
  }
  const ops = [...byOp.entries()].map(([op, m]) => ({ op, m, n: [...m.values()].reduce((a, b) => a + b, 0) })).sort((a, b) => b.n - a.n).slice(0, 12);
  const max = Math.max(1, ...ops.flatMap((o) => [...o.m.values()]));
  const total = ops.reduce((a, o) => a + o.n, 0);
  const top = ops[0];
  return (
    <Section
      title="命中分布"
      desc={top ? `${ops.length} 个账号命中 ${total} 次；${nameOf(top.op)} 一人占 ${Math.round((top.n / Math.max(1, total)) * 100)}%` : "这段时间没有命中"}
    >
      <div className="hm-cats">
        {[...cats.entries()].sort((a, b) => b[1] - a[1]).map(([c, n]) => (
          <span key={c} className="tag bad">{c}<b>{n}</b></span>
        ))}
      </div>
      {ops.length > 0 && (
        <div className="hm" style={{ gridTemplateColumns: `minmax(120px, 180px) repeat(${days.length}, minmax(10px, 1fr)) 44px` }}>
          <span />
          {days.map((d, i) => <span key={d} className="hm-day">{i === 0 || i === days.length - 1 || d.endsWith("01") || (days.length <= 14 && i % 2 === 0) ? d.slice(5) : ""}</span>)}
          <span className="hm-day r">合计</span>
          {ops.map((o) => (
            <div key={o.op} className={`hm-row${account === o.op ? " on" : ""}`} role="button" tabIndex={0} onClick={() => onPick(o.op)} onKeyDown={(e) => e.key === "Enter" && onPick(o.op)}>
              <span className="hm-name">{nameOf(o.op)}</span>
              {days.map((d) => {
                const n = o.m.get(d) || 0;
                return <i key={d} className={n ? "hit" : ""} style={n ? { opacity: 0.3 + 0.7 * (n / max) } : undefined} title={`${d}：${n} 次`} />;
              })}
              <span className="hm-n">{o.n}</span>
            </div>
          ))}
        </div>
      )}
    </Section>
  );
}

export default function CompliancePage() {
  const { token } = useAuth();
  const accounts = useAccountIndex();
  const textOf = (name: string) => { const op = accounts.get(name); return op ? accountText(op) : name; };
  const [sp, patch] = useUrlParams();
  const [rangeState, setRange] = useRangeQuery("compliance", "7", RANGES);
  const engine = sp.get("engine") || "";
  const account = sp.get("op") || "";

  const { start, end } = resolveRange(rangeState);
  // 服务端窗口：全部 = 0；否则从起始日算到今天
  const winDays = rangeState.range === "all" ? 0 : Math.max(1, daysBetween(start, todayISO()));
  const serverSide = rangeState.range !== "custom" && !engine;

  const [data, setData] = useState<Overview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const requestId = useRef(0);

  const load = useCallback(async () => {
    if (!token) return;
    const id = ++requestId.current;
    setLoading(true);
    try {
      const result = await rpc<Overview>(token, "admin_compliance_overview", { days: winDays });
      if (id === requestId.current) {
        setData(result);
        setError("");
      }
    } catch (e) {
      if (id === requestId.current) setError(errText(e));
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }, [token, winDays]);
  useEffect(() => {
    void load();
  }, [load]);
  useAdminEvents(token, (topic) => topic === "compliance", () => void load());

  // 范围 + 引擎筛过的命中（不含账号条件：汇总表要靠它挑账号）
  const scoped = useMemo(
    () =>
      (data?.hits || []).filter((h) => {
        if (engine && h.engine !== engine) return false;
        if (rangeState.range === "all") return true;
        const day = localDay(h.created_at);
        return !!day && day >= start && day <= end;
      }),
    [data, engine, rangeState.range, start, end],
  );
  const detail = account ? scoped.filter((h) => h.operator === account) : scoped;

  // 汇总：预设范围且不筛引擎时直接用服务端数字；否则按筛后的明细重算，只留有命中的账号
  const rows = useMemo(() => {
    const base = data?.per_operator || [];
    if (serverSide) return base;
    return base
      .map((r) => {
        const own = scoped.filter((h) => h.operator === r.operator);
        return { ...r, recent_hits: own.length, last_hit_at: own[0]?.created_at || "" };
      })
      .filter((r) => r.recent_hits > 0);
  }, [data, serverSide, scoped]);
  const latestCategory = (op: string) => scoped.find((h) => h.operator === op)?.category || "不可用";
  const accountNames = useMemo(() => [...new Set([...(data?.per_operator || []).map((r) => r.operator), ...(data?.hits || []).map((h) => h.operator)])].sort(), [data]);

  const incomplete = Boolean(data?.failures.length);
  let accountEmpty = "没有命中账号";
  if (loading) accountEmpty = "加载中…";
  else if (error) accountEmpty = "账号列表读取失败";
  else if (incomplete) accountEmpty = "账号记录不完整";
  let emptyHeading = "所选范围内没有命中记录";
  if (loading) emptyHeading = "正在更新命中记录…";
  else if (error) emptyHeading = "本次查询未完成";
  else if (incomplete) emptyHeading = "节点数据读取不完整";

  const rangeHead = rangeState.range === "all" ? "全部" : rangeState.range === "custom" ? "范围内" : `近 ${rangeState.range} 天`;
  const toggle = (op: string) => patch({ op: account === op ? undefined : op });

  const sumCols: Col<Row>[] = [
    { key: "op", label: "账号", w: "1.4fr", sort: (r) => r.operator, render: (r) => <div className="name"><div className="t"><b><AccountLabel op={accounts.get(r.operator)} fallback={r.operator} /></b></div></div> },
    {
      key: "recent",
      label: rangeHead,
      w: "100px",
      align: "r",
      sort: (r) => r.recent_hits,
      render: (r) => <span className="c r"><span className={r.recent_hits > 3 ? "badge danger" : "badge warn"}>{r.recent_hits}</span></span>,
    },
    { key: "total", label: "累计", w: "100px", align: "r", sort: (r) => r.total_hits, render: (r) => <span className="c r num">{engine ? "—" : r.total_hits}</span> },
    { key: "cat", label: "最近命中分类", w: "1.4fr", render: (r) => <span className="c">{latestCategory(r.operator)}</span> },
    { key: "last", label: "最近一次命中", w: "1.4fr", sort: (r) => r.last_hit_at || "", render: (r) => <span className="c num"><RelTime value={r.last_hit_at} empty="不可用" /></span> },
  ];

  const hitCols: Col<Hit>[] = [
    { key: "t", label: "时间", w: "130px", sort: (h) => h.created_at, render: (h) => <span className="c num"><RelTime value={h.created_at} empty="不可用" /></span> },
    { key: "op", label: "账号", w: "110px", sort: (h) => h.operator, render: (h) => <span className="c v"><AccountLabel op={accounts.get(h.operator)} fallback={h.operator} /></span> },
    { key: "node", label: "节点", w: "110px", sort: (h) => h.node, render: (h) => <span className="c">{h.node}</span> },
    { key: "eng", label: "引擎", w: "80px", sort: (h) => h.engine, render: (h) => <span className="c">{engineLabel(h.engine)}</span> },
    { key: "model", label: "模型", w: "1.2fr", render: (h) => <span className="c">{h.model || (h.engine === "codex" ? "协议不提供" : "不可用")}</span> },
    { key: "sid", label: "会话 ID", w: "1.4fr", render: (h) => <span className="c"><Copyable text={h.session_id} /></span> },
    { key: "cat", label: "分类", w: "110px", sort: (h) => h.category, render: (h) => <span className="c">{h.category}</span> },
    { key: "exp", label: "拒答说明", w: "2fr", render: (h) => <Expand text={h.explanation || "不可用"} /> },
  ];

  const hasFilter = !!(engine || account);

  return (
    <>
      <PageHeader
        title="合规审查"
        busy={loading && !!data}
        actions={
          <button className="icon-btn" disabled={loading} onClick={() => void load()} title="刷新" type="button">
            <IconRefresh />
          </button>
        }
      />
      <PageBody>
        <QueryBar onClear={hasFilter ? () => patch({ engine: undefined, op: undefined }) : undefined}>
          <RangeChip state={rangeState} onChange={setRange} ranges={RANGES} />
          <Chip label="引擎" value={engine ? engineLabel(engine) : undefined} onClear={() => patch({ engine: undefined })}>
            {(close) => (
              <OptionList
                value={engine}
                options={[{ value: "claude", label: "Claude" }, { value: "codex", label: "Codex" }]}
                onPick={(v) => {
                  patch({ engine: v });
                  close();
                }}
              />
            )}
          </Chip>
          <Chip label="账号" value={account ? textOf(account) : undefined} onClear={() => patch({ op: undefined })}>
            {(close) => (
              <OptionList
                value={account}
                empty={accountEmpty}
                options={accountNames.map((n) => ({ value: n, label: textOf(n) }))}
                onPick={(v) => {
                  patch({ op: v });
                  close();
                }}
              />
            )}
          </Chip>
        </QueryBar>

        {error && <ErrorBar onRetry={() => void load()}>{error}</ErrorBar>}
        {(data?.failures || []).map((f) => (
          <ErrorBar key={f.node_id} onRetry={() => void load()}>
            未能读取节点 {f.name} 的合规记录。{f.error}
          </ErrorBar>
        ))}

        {data && rows.length === 0 && detail.length === 0 ? (
          <Section title="命中情况">
            <div className="empty-hero">
              <span className="empty-hero-ic"><IconShield /></span>
              <h3>{emptyHeading}</h3>
              <div className="empty-hero-act">
                {rangeState.range !== "all" && (
                  <button type="button" className="secondary" onClick={() => setRange({ range: "all", from: "", to: "" })}>看全部时间</button>
                )}
                {hasFilter && (
                  <button type="button" className="secondary" onClick={() => patch({ engine: undefined, op: undefined })}>清除筛选</button>
                )}
              </div>
            </div>
          </Section>
        ) : (
          <>
          {scoped.length > 0 && <HitMap hits={scoped} start={rangeState.range === "all" ? addDaysISO(todayISO(), -29) : start} end={rangeState.range === "all" ? todayISO() : end} account={account} onPick={toggle} nameOf={textOf} />}
          <DataGrid
            title="按账号汇总"
            desc="选中账号可筛选明细"
            cols={sumCols}
            rows={rows}
            rowKey={(r) => r.operator}
            onRowClick={(r) => toggle(r.operator)}
            rowClass={(r) => (r.operator === account ? "on" : "")}
            loading={loading && !data}
            empty="这段时间没有人触发官方分类器。"
            defaultSort={{ key: "recent", dir: "desc" }}
          />

          <DataGrid
            title="命中明细"
            desc={`${detail.length} 条${account ? ` · 只看 ${textOf(account)}` : ""} · 每个节点最多取最近 200 条`}
            cols={hitCols}
            rows={detail}
            rowKey={(h) => h.id}
            loading={loading && !data}
            empty="这段时间内没有明细。"
            defaultSort={{ key: "t", dir: "desc" }}
            minWidth={1080}
          />
          </>
        )}
      </PageBody>
    </>
  );
}
