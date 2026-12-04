/**
 * 用量 —— 跨节点聚合的 Token / 费用。
 * 查询条：时间 / 节点 / 账号。结果：四格汇总 → 趋势（按日 / 按小时）→ 按账号 / 按节点 / 按模型三张表。
 * 一个节点读不到只让它自己那一行报错，不影响其余节点。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { rpc } from "../api";
import { useAuth } from "../auth";
import { AccountLabel, accountName, accountSpace, isAiAccount, useAccountIndex } from "../components/AccountLabel";
import { EmptyState, ErrorBar, PageBody, PageHeader, Ring, Section, Segmented, Stat, Stats, StatusDot, type Tone } from "../components/ui";
import { IconRefresh, IconSpark, IconUsage, IconUsers } from "../icons";
import "../styles/insights.css";
import { DataGrid, type Col } from "./insights/DataGrid";
import { engineLabel, errText, fmt, fmtCacheHitRate, fmtCost, fmtExact, fmtParts, todayISO } from "./insights/format";
import { MiniTrend, TokenMeter, type DailyRow } from "./insights/parts";
import { RankCard } from "./insights/rank";
import { cacheRate, Delta, InsightCard, pctChange, prevWindow, TrendPanel, usageInsights } from "./insights/trend";
import { Chip, OptionList, QueryBar, RangeChip, resolveRange, useRangeQuery, useUrlParams, type RangeKey } from "./insights/query";

// 其他页面历史上从这里取格式化函数，保留导出。
export { addDaysISO, fmt, fmtExact, fmtParts, todayISO } from "./insights/format";

type ModelRow = { engine: string; model: string; total_tokens: number; total_cost_usd: number; turns: number };
type OpRow = {
  operator: string;
  operator_id?: string;
  total_tokens: number;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
  total_cost_usd: number;
  turns: number;
  node_count?: number;
  daily: DailyRow[];
};
type Totals = {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  cache_creation_tokens?: number;
  total_tokens?: number;
  total_cost_usd?: number;
  turns?: number;
  operators?: number;
};
type NodeRow = {
  node_id: string;
  name: string;
  status?: string;
  error?: string;
  totals: Totals;
  daily: DailyRow[];
  models: ModelRow[];
  per_operator: OpRow[];
};
type Overview = {
  days: number;
  start_date: string;
  end_date: string;
  granularity: "day" | "hour";
  totals: Totals;
  daily: DailyRow[];
  models: ModelRow[];
  per_operator: OpRow[];
  per_node: NodeRow[];
};

type Tab = "account" | "space" | "node" | "model";
const RANGES: RangeKey[] = ["today", "7", "30", "90", "custom"];

type SpaceRow = { key: string; spaceId?: string; name: string; accounts: number; total_tokens: number; total_cost_usd: number; turns: number };

function totalsFromOp(row?: OpRow | null): Totals {
  if (!row) return {};
  return { ...row, operators: 1 };
}

function nodeStatusLabel(status?: string) {
  return status === "online" ? "在线" : status === "degraded" ? "降级" : status === "offline" ? "离线" : status || "未知";
}
function nodeStatusTone(status?: string, error?: string): Tone {
  return error ? "bad" : status === "online" ? "ok" : status === "degraded" ? "warn" : "off";
}

/** 顶部关键数字，加下面单独一块「Token 构成」。 */
function Summary({ totals, prev }: { totals: Totals; prev?: Totals | null }) {
  const turns = totals.turns || 0;
  const tokens = fmtParts(totals.total_tokens || 0);
  const parts = [
    { key: "input", label: "输入", value: totals.input_tokens || 0, shade: "var(--accent)" },
    { key: "cache_read", label: "缓存命中", value: totals.cache_read_tokens || 0, shade: "var(--d2)" },
    { key: "cache_creation", label: "缓存写入", value: totals.cache_creation_tokens || 0, shade: "var(--d3)" },
    { key: "output", label: "输出", value: totals.output_tokens || 0, shade: "var(--d4)" },
  ];
  const sum = parts.reduce((acc, p) => acc + p.value, 0);
  return (
    <>
      <Stats>
          <Stat icon={<span className="stat-cur">$</span>} label="费用（美元）" value={fmtCost(totals.total_cost_usd || 0)} sub={<Delta invert value={pctChange(totals.total_cost_usd || 0, prev?.total_cost_usd)} />} />
          <Stat
            icon={<IconUsage />}
            label="总 Token"
            value={<span title={fmtExact(totals.total_tokens || 0)}>{tokens.num}</span>}
            unit={tokens.unit}
            sub={<><Delta value={pctChange(totals.total_tokens || 0, prev?.total_tokens)} /> · {turns} 轮</>}
          />
          <Stat icon={<IconUsers />} label="活跃账号" value={totals.operators || 0} sub={<Delta value={pctChange(totals.operators || 0, prev?.operators)} />} />
          <Stat
            icon={<IconSpark />}
            label="缓存命中率"
            value={fmtCacheHitRate(totals)}
            sub={<Delta pt value={cacheRate(totals) !== null && cacheRate(prev) !== null ? cacheRate(totals)! - cacheRate(prev)! : null} />}
            viz={<CacheRing totals={totals} />}
          />
      </Stats>
      <Section title="Token 构成">
        <div className="ins-split-bar">
          {parts.map((p) => (
            <div key={p.key} style={{ width: sum > 0 ? `${(p.value / sum) * 100}%` : "0%", background: p.shade }} title={`${p.label} ${fmtExact(p.value)}`} />
          ))}
        </div>
        <div className="ins-split-legend">
          {parts.map((p) => (
            <span key={p.key} className="it" title={fmtExact(p.value)}>
              <i style={{ background: p.shade }} />
              <span className="k">{p.label}</span>
              <b>{fmt(p.value)}</b>
              <em>{sum > 0 ? `${((p.value / sum) * 100).toFixed(1)}%` : "—"}</em>
            </span>
          ))}
        </div>
      </Section>
    </>
  );
}

/** 缓存命中率的环形图：命中 /（输入 + 命中 + 写入）。 */
function CacheRing({ totals }: { totals: Totals }) {
  const read = totals.cache_read_tokens || 0;
  const all = read + (totals.input_tokens || 0) + (totals.cache_creation_tokens || 0);
  return all > 0 ? <Ring value={(read / all) * 100} tone="ok" label="" /> : null;
}

/** 当前筛选（节点 / 账号）下要展示的那份数据；本期和上一周期共用。 */
function viewOf(data: Overview | null, nodeId: string, op: string) {
  if (!data) return null;
  const node = nodeId ? data.per_node.find((n) => n.node_id === nodeId) || null : null;
  const opRows = node ? node.per_operator : data.per_operator;
  if (op) {
    const opRow = opRows.find((r) => r.operator === op) || null;
    return { totals: totalsFromOp(opRow), daily: opRow?.daily || [], accounts: [] as OpRow[], models: [] as ModelRow[], opMissing: !opRow };
  }
  const src = node || data;
  return { totals: (node ? node.totals : data.totals) || {}, daily: src.daily || [], accounts: opRows, models: src.models || [], opMissing: false };
}

export default function UsagePage() {
  const { token } = useAuth();
  const [sp, patch] = useUrlParams();
  const [rangeState, setRange] = useRangeQuery("usage", "7", RANGES);
  const nodeId = sp.get("node") || "";
  const op = sp.get("op") || "";
  const tabParam = sp.get("tab") as Tab | null;

  const accounts = useAccountIndex();
  const { start, end, days } = resolveRange(rangeState);
  const [data, setData] = useState<Overview | null>(null);
  const [prev, setPrev] = useState<Overview | null>(null);
  const [focus, setFocus] = useState<string | null>(null);
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(true);
  const seq = useRef(0);

  const load = async () => {
    if (!token) return;
    const mine = ++seq.current;
    setLoading(true);
    setErr("");
    try {
      // 上一周期只用来算环比，读不到不挡本期
      const pw = prevWindow(start, end);
      const [r, p] = await Promise.all([
        rpc<Overview>(token, "admin_usage_overview", { days, start_date: start, end_date: end }),
        rpc<Overview>(token, "admin_usage_overview", { days: pw.days, start_date: pw.start, end_date: pw.end }).catch(() => null),
      ]);
      if (mine === seq.current) {
        setData(r);
        setPrev(p);
      }
    } catch (e) {
      if (mine === seq.current) setErr(errText(e));
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  };
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, days, start, end]);

  const nodes = data?.per_node || [];
  const selectedNode = nodes.find((n) => n.node_id === nodeId) || null;
  const failedNodes = nodes.filter((n) => n.error);
  const granularity = data?.granularity || "day";

  const view = useMemo(() => viewOf(data, nodeId, op), [data, nodeId, op]);
  const prevView = useMemo(() => viewOf(prev, nodeId, op), [prev, nodeId, op]);
  const prevOps = useMemo(() => new Map((prevView?.accounts || []).map((r) => [r.operator, r.total_tokens || 0])), [prevView]);
  const prevModels = useMemo(() => new Map((prevView?.models || []).map((r) => [`${r.engine}:${r.model}`, r.total_tokens || 0])), [prevView]);

  // 每个节点上「当前筛选」的用量：op 筛选时是该账号在各节点的用量，否则是节点整体
  const nodeRows = useMemo(
    () =>
      nodes.map((n) => {
        if (!op) return { ...n, shown: { totals: n.totals || {}, daily: n.daily || [] } };
        const row = n.per_operator.find((r) => r.operator === op);
        return { ...n, shown: { totals: totalsFromOp(row), daily: row?.daily || [] } };
      }),
    [nodes, op],
  );
  // 账号用量按所在团队空间汇总：数字员工归各自空间，真人合成一行。口径就是上面的节点用量，不另取数。
  const spaceRows = useMemo(() => {
    const by = new Map<string, SpaceRow>();
    for (const r of view?.accounts || []) {
      const a = accounts.get(r.operator_id || r.operator);
      const key = !a ? "__unknown" : !isAiAccount(a) ? "__human" : a.employee ? a.employee.space_id : "__orphan";
      const cur =
        by.get(key) ||
        {
          key,
          spaceId: a?.employee?.space_id,
          name: !a ? "未识别账号" : !isAiAccount(a) ? "真人账号" : a.employee ? a.employee.space_name : "团队空间已删除",
          accounts: 0,
          total_tokens: 0,
          total_cost_usd: 0,
          turns: 0,
        };
      cur.accounts += 1;
      cur.total_tokens += r.total_tokens || 0;
      cur.total_cost_usd += r.total_cost_usd || 0;
      cur.turns += r.turns || 0;
      by.set(key, cur);
    }
    return [...by.values()];
  }, [view, accounts]);
  const maxSpace = Math.max(1, ...spaceRows.map((r) => r.total_tokens));
  const maxNode = Math.max(1, ...nodeRows.map((n) => n.shown.totals.total_tokens || 0));
  const maxAcc = Math.max(1, ...(view?.accounts || []).map((r) => r.total_tokens || 0));
  const maxModel = Math.max(1, ...(view?.models || []).map((r) => r.total_tokens || 0));

  const tabs: { key: Tab; label: string }[] = op
    ? [{ key: "node", label: "按节点" }]
    : selectedNode
      ? [{ key: "account", label: "按账号" }, { key: "space", label: "按团队空间" }, { key: "model", label: "按模型" }]
      : [{ key: "account", label: "按账号" }, { key: "space", label: "按团队空间" }, { key: "node", label: "按节点" }, { key: "model", label: "按模型" }];
  const tab = tabs.find((t) => t.key === tabParam)?.key || tabs[0].key;

  const opLink = (row: OpRow) => (
    <div className="name">
      <div className="t">
        {row.operator_id ? (
          <Link className="link" to={`/operators/${encodeURIComponent(row.operator_id)}`} onClick={(e) => e.stopPropagation()}>
            <b><AccountLabel op={accounts.get(row.operator_id || row.operator)} fallback={row.operator} /></b>
          </Link>
        ) : (
          <b><AccountLabel op={accounts.get(row.operator)} fallback={row.operator} /></b>
        )}
      </div>
    </div>
  );

  const accountCols: Col<OpRow>[] = [
    { key: "op", label: "账号", w: "1.4fr", sort: (r) => r.operator, render: opLink },
    { key: "tok", label: "Token", w: "2fr", sort: (r) => r.total_tokens || 0, render: (r) => <TokenMeter value={r.total_tokens} max={maxAcc} /> },
    { key: "cost", label: "费用", w: "100px", align: "r", sort: (r) => r.total_cost_usd || 0, render: (r) => <span className="c r num">{fmtCost(r.total_cost_usd)}</span> },
    { key: "turns", label: "轮次", w: "80px", align: "r", sort: (r) => r.turns || 0, render: (r) => <span className="c r num">{r.turns || 0}</span> },
    ...(selectedNode
      ? []
      : [{ key: "nc", label: "节点数", w: "80px", align: "r" as const, sort: (r: OpRow) => r.node_count || 0, render: (r: OpRow) => <span className="c r num">{r.node_count || 0}</span> }]),
    {
      key: "drill",
      label: "",
      w: "90px",
      align: "r",
      render: (r) => (
        <button type="button" className="quiet sm" onClick={() => patch({ op: r.operator, tab: undefined })}>
          拆到节点
        </button>
      ),
    },
  ];

  const spaceCols: Col<SpaceRow>[] = [
    {
      key: "space",
      label: "团队空间",
      w: "1.4fr",
      sort: (r) => r.name,
      render: (r) => (
        <div className="name">
          <div className="t">
            {r.spaceId ? <Link className="link" to={`/teams/${encodeURIComponent(r.spaceId)}`}><b>{r.name}</b></Link> : <b>{r.name}</b>}
          </div>
        </div>
      ),
    },
    { key: "tok", label: "Token", w: "2fr", sort: (r) => r.total_tokens, render: (r) => <TokenMeter value={r.total_tokens} max={maxSpace} /> },
    { key: "cost", label: "费用", w: "100px", align: "r", sort: (r) => r.total_cost_usd, render: (r) => <span className="c r num">{fmtCost(r.total_cost_usd)}</span> },
    { key: "turns", label: "轮次", w: "80px", align: "r", sort: (r) => r.turns, render: (r) => <span className="c r num">{r.turns}</span> },
    { key: "n", label: "账号", w: "70px", align: "r", sort: (r) => r.accounts, render: (r) => <span className="c r num">{r.accounts}</span> },
  ];

  type NodeShown = (typeof nodeRows)[number];
  const nodeCols: Col<NodeShown>[] = [
    {
      key: "name",
      label: "节点",
      w: "1.4fr",
      sort: (n) => n.name,
      render: (n) => (
        <div className="name"><div className="t"><Link className="link" to={`/nodes/${encodeURIComponent(n.node_id)}`}><b>{n.name}</b></Link></div></div>
      ),
    },
    { key: "st", label: "状态", w: "90px", render: (n) => <StatusDot tone={nodeStatusTone(n.status, n.error)}>{n.error ? "失败" : nodeStatusLabel(n.status)}</StatusDot> },
    { key: "tok", label: "Token", w: "2fr", sort: (n) => n.shown.totals.total_tokens || 0, render: (n) => <TokenMeter value={n.shown.totals.total_tokens || 0} max={maxNode} /> },
    { key: "trend", label: "趋势", w: "120px", render: (n) => <MiniTrend daily={n.shown.daily} granularity={granularity} /> },
    { key: "cost", label: "费用", w: "100px", align: "r", sort: (n) => n.shown.totals.total_cost_usd || 0, render: (n) => <span className="c r num">{fmtCost(n.shown.totals.total_cost_usd || 0)}</span> },
    { key: "turns", label: "轮次", w: "80px", align: "r", sort: (n) => n.shown.totals.turns || 0, render: (n) => <span className="c r num">{n.shown.totals.turns || 0}</span> },
    ...(op ? [] : [{ key: "ops", label: "账号", w: "70px", align: "r" as const, sort: (n: NodeShown) => n.shown.totals.operators || 0, render: (n: NodeShown) => <span className="c r num">{n.shown.totals.operators || 0}</span> }]),
    {
      key: "only",
      label: "",
      w: "80px",
      align: "r",
      render: (n) =>
        n.error ? null : (
          <button type="button" className="quiet sm" onClick={() => patch({ node: n.node_id, tab: undefined })}>
            仅看
          </button>
        ),
    },
  ];

  const modelCols: Col<ModelRow>[] = [
    { key: "m", label: "模型", w: "1.6fr", sort: (r) => r.model, render: (r) => <div className="name"><div className="t"><b>{r.model}</b></div></div> },
    { key: "e", label: "引擎", w: "90px", sort: (r) => r.engine, render: (r) => <span className="c">{engineLabel(r.engine)}</span> },
    { key: "tok", label: "Token", w: "2fr", sort: (r) => r.total_tokens || 0, render: (r) => <TokenMeter value={r.total_tokens} max={maxModel} /> },
    { key: "cost", label: "费用", w: "100px", align: "r", sort: (r) => r.total_cost_usd || 0, render: (r) => <span className="c r num">{fmtCost(r.total_cost_usd)}</span> },
    { key: "turns", label: "轮次", w: "80px", align: "r", sort: (r) => r.turns || 0, render: (r) => <span className="c r num">{r.turns || 0}</span> },
  ];

  // 「这笔钱烧在哪个引擎上」：按引擎汇总模型行
  const engineSummary = useMemo(() => {
    const by = new Map<string, number>();
    for (const m of view?.models || []) by.set(m.engine, (by.get(m.engine) || 0) + (m.total_tokens || 0));
    return [...by.entries()].sort((a, b) => b[1] - a[1]).map(([e, t]) => `${engineLabel(e)} ${fmt(t)}`).join(" · ");
  }, [view]);


  // 按小时 / 按日：后端只在单日范围给小时数据
  const setGranularity = (g: "day" | "hour") => {
    if (g === granularity) return;
    if (g === "hour") setRange(end === todayISO() ? { range: "today", from: "", to: "" } : { range: "custom", from: end, to: end });
    else setRange({ range: "7", from: "", to: "" });
  };

  const nameOf = (username: string) => {
    const a = accounts.get(username);
    return a && isAiAccount(a) ? `${accountName(a)} · ${accountSpace(a)}` : username;
  };
  const insights = useMemo(
    () =>
      view && !view.opMissing
        ? usageInsights({ ...view, per_operator: view.accounts, granularity }, prevView ? { ...prevView, per_operator: prevView.accounts } : null, {
            nameOf: (u) => nameOf(u),
            isAi: op ? undefined : (r) => {
              const a = accounts.get(r.operator_id || r.operator);
              return a ? isAiAccount(a) : undefined;
            },
            usageTo: op ? undefined : (t) => `?${new URLSearchParams({ ...Object.fromEntries(sp), tab: t })}`,
          })
        : [],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [view, prevView, granularity, accounts, op],
  );

  const tabSwitch = tabs.length > 1 ? <Segmented value={tab} onChange={(k) => patch({ tab: k })} options={tabs.map((t) => ({ value: t.key, label: t.label }))} /> : undefined;

  const accOptions = (selectedNode ? selectedNode.per_operator : data?.per_operator || []).map((r) => ({
    value: r.operator,
    label: nameOf(r.operator),
    text: nameOf(r.operator),
    hint: fmt(r.total_tokens || 0),
  }));
  const hasFilter = !!(nodeId || op);

  return (
    <>
      <PageHeader
        title="用量"
        busy={loading && !!data}
        actions={
          <button type="button" className="icon-btn" title="刷新" onClick={() => void load()}>
            <IconRefresh />
          </button>
        }
      />
      <PageBody>
        <QueryBar onClear={hasFilter ? () => patch({ node: undefined, op: undefined, tab: undefined }) : undefined}>
          <RangeChip state={rangeState} onChange={setRange} ranges={RANGES} />
          <Chip label="节点" value={nodeId ? selectedNode?.name || nodeId : undefined} onClear={() => patch({ node: undefined })}>
            {(close) => (
              <OptionList
                value={nodeId}
                empty={data ? "没有节点" : "加载中…"}
                options={nodes.map((n) => ({ value: n.node_id, label: n.name, text: n.name, hint: n.error ? "拉取失败" : fmt(n.totals?.total_tokens || 0) }))}
                onPick={(v) => {
                  patch({ node: v });
                  close();
                }}
              />
            )}
          </Chip>
          <Chip label="账号" value={op ? nameOf(op) : undefined} onClear={() => patch({ op: undefined, tab: undefined })}>
            {(close) => (
              <OptionList
                value={op}
                empty={data ? "所选范围内没有账号用量" : "加载中…"}
                options={accOptions}
                onPick={(v) => {
                  patch({ op: v, tab: undefined });
                  close();
                }}
              />
            )}
          </Chip>
        </QueryBar>

        {err && <ErrorBar onRetry={() => void load()}>{err}</ErrorBar>}
        {!selectedNode && failedNodes.length > 0 && (
          <p className="resource-warning">
            已计入 {nodes.length - failedNodes.length}/{nodes.length} 个节点。读不到：{failedNodes.map((n) => n.name).join("、")}。
          </p>
        )}

        {!data || !view ? (
          err ? null : <Section><EmptyState loading /></Section>
        ) : selectedNode?.error ? (
          <Section><EmptyState>该节点用量不可用：{selectedNode.error}</EmptyState></Section>
        ) : (
          <>
            <Summary totals={view.totals} prev={prevView && !prevView.opMissing ? prevView.totals : null} />
            <div className="trend-split">
              <TrendPanel
                title={granularity === "hour" ? "按小时趋势" : "按日趋势"}
                desc={granularity === "hour" ? `${data.start_date} 每小时` : `${data.start_date} 至 ${data.end_date}`}
                prev={prevView?.daily || null}
                focus={focus}
                actions={
                  <Segmented
                    value={granularity}
                    onChange={setGranularity}
                    options={[{ value: "day", label: "按日" }, { value: "hour", label: "按小时" }]}
                  />
                }
                daily={view.daily}
                granularity={granularity}
                empty={view.opMissing ? `所选范围内${selectedNode ? "该节点上" : ""}账号「${nameOf(op)}」没有用量` : undefined}
              />
              <InsightCard items={insights} focus={focus} onFocus={setFocus} desc={!prev ? "上一周期读不到，只看本期" : prev.start_date === prev.end_date ? `对比 ${prev.start_date.slice(5)} 全天` : `对比上一周期 ${prev.start_date.slice(5)} 至 ${prev.end_date.slice(5)}`} />
            </div>

            <div className="rank-cards">
              <RankCard
                title="账号 Token 排行"
                empty="暂无账号用量"
                items={view.accounts.map((r) => ({ key: r.operator, name: nameOf(r.operator), sub: `${r.turns} 轮`, tokens: r.total_tokens || 0, cost: r.total_cost_usd || 0, prev: prevView ? prevOps.get(r.operator) || 0 : undefined }))}
              />
              <RankCard
                title="模型 Token 排行"
                empty="暂无模型用量"
                items={view.models.map((r) => ({ key: `${r.engine}:${r.model}`, name: r.model, sub: engineLabel(r.engine), tokens: r.total_tokens || 0, cost: r.total_cost_usd || 0, prev: prevView ? prevModels.get(`${r.engine}:${r.model}`) || 0 : undefined }))}
              />
              <RankCard
                title="团队空间 Token 排行"
                empty="暂无用量"
                items={spaceRows.map((r) => ({ key: r.key, name: r.name, sub: `${r.accounts} 个账号`, tokens: r.total_tokens || 0, cost: r.total_cost_usd || 0 }))}
              />
            </div>

            {tab === "account" && (
              <DataGrid
                title="明细"
                actions={tabSwitch}
                cols={accountCols}
                rows={view.accounts}
                rowKey={(r) => r.operator}
                empty={selectedNode ? "该节点暂无账号用量" : "暂无账号用量"}
                defaultSort={{ key: "tok", dir: "desc" }}
              />
            )}
            {tab === "space" && (
              <DataGrid
                title="明细"
                desc="数字员工按所在团队空间汇总，真人账号合为一行"
                actions={tabSwitch}
                cols={spaceCols}
                rows={spaceRows}
                rowKey={(r) => r.key}
                empty="暂无账号用量"
                defaultSort={{ key: "tok", dir: "desc" }}
              />
            )}
            {tab === "node" && (
              <DataGrid
                title="明细"
                actions={tabSwitch}
                cols={nodeCols}
                rows={nodeRows}
                rowKey={(n) => n.node_id}
                empty="尚未注册 Execution Node"
                defaultSort={{ key: "tok", dir: "desc" }}
                spanRest={{ from: 2, when: (n) => (n.error ? <span title={n.error}>{n.error}</span> : null) }}
              />
            )}
            {tab === "model" && (
              <DataGrid
                title="明细"
                actions={tabSwitch}
                cols={modelCols}
                rows={view.models}
                desc={engineSummary}
                rowKey={(r) => `${r.engine}:${r.model}`}
                empty="暂无模型用量"
                defaultSort={{ key: "tok", dir: "desc" }}
              />
            )}
          </>
        )}
      </PageBody>
    </>
  );
}
