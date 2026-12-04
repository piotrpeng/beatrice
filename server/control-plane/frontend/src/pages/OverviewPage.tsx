/**
 * 概览：最上面是「服务链路」大卡（客户端 → 控制面 → 执行节点 → 引擎 → 模型，每段写状态和原因，下面是待处理），再下面 4 张指标卡、节点健康表和消耗排行卡。没有任何写操作。
 *
 * 每个数据块独立加载、独立失败：一块读不到只在那一块里显示原因，不连累别的块。
 * 时间范围只影响 Token 相关的块（Token 总量与迷你趋势、消耗排行、模型占比）。
 * 只用只读 RPC：admin_node_list / admin_operator_list / admin_team_space_list / admin_usage_overview / admin_node_runtime_snapshot（不带 refresh）
 * / admin_node_install_overview / admin_compliance_overview / admin_platform_settings_get / admin_client_release_list
 * / admin_client_log_list / admin_engine_node_versions / admin_engine_update_check（不带 force，走控制面缓存）。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { checkEngineUpdates, getEngineNodeVersions, getGlobalControlSettings, getNodeRuntimeSnapshot, listClientLogs, listClientReleases, getNodeDeployment, listNodes, listOperators, listTeamSpaces, MODEL_ENGINE_LABELS, MODEL_ENGINES, rpc, type ControlPlaneNode } from "../api";
import { useAuth } from "../auth";
import { useAdminRevision } from "../adminEvents";
import { list, normalizeUser } from "../components/nodeResources";
import { Meter, PageBody, PageHeader, RelTime,  Segmented, Stat, Stats, StatusDot, usePersistedState, type Tone } from "../components/ui";
import { IconLayers, IconRefresh, IconSpark, IconUsage, IconUsers } from "../icons";
import "../styles/insights.css";
import { DataGrid, type Col } from "./insights/DataGrid";
import { addDaysISO, engineLabel, errText, fmtParts, todayISO } from "./insights/format";
import { type DailyRow } from "./insights/parts";
import { Delta, pctChange, prevWindow } from "./insights/trend";
import { RankCard } from "./insights/rank";
import { IcoCP, IcoEngine, IcoGateway, IcoLaptop, IcoNodes, ServiceChain, type ChainStage } from "./insights/chain";
import { engineCatalogMeta, engineCatalogView, savedAuthModes } from "./models/common";

// UsagePage 曾经导出这些，保持从概览入口也能拿到。
export { addDaysISO, fmt, fmtExact, fmtParts, todayISO } from "./insights/format";

type Block<T> = { data: T | null; err: string; loading: boolean; at: number };

/** 独立数据块：依赖或 tick 变化就重取；失败只记 err（保留上次成功的数据），不抛。 */
function useBlock<T>(load: () => Promise<T>, deps: unknown[], tick: number): Block<T> {
  const [state, setState] = useState<Block<T>>({ data: null, err: "", loading: true, at: 0 });
  useEffect(() => {
    let alive = true;
    setState((s) => ({ ...s, loading: true }));
    load().then(
      (data) => alive && setState({ data, err: "", loading: false, at: Date.now() }),
      (e) => alive && setState((s) => ({ ...s, err: errText(e), loading: false })),
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  return state;
}

type UsageData = {
  start_date?: string;
  end_date?: string;
  granularity?: "day" | "hour";
  totals?: {
    total_tokens?: number;
    input_tokens?: number;
    output_tokens?: number;
    cache_read_tokens?: number;
    cache_creation_tokens?: number;
    total_cost_usd?: number;
    turns?: number;
    sessions?: number;
    operators?: number;
  };
  daily?: DailyRow[];
  models?: { engine: string; model: string; total_tokens: number; total_cost_usd?: number }[];
  per_operator?: { operator: string; operator_id?: string; total_tokens: number; total_cost_usd?: number; turns?: number }[];
};

type SessionData = { claude: number; codex: number; codexKnown: boolean; failed: number; byNode: Record<string, number | null> };

const RANGES = [
  { value: "1", label: "今天" },
  { value: "7", label: "近 7 天" },
  { value: "30", label: "近 30 天" },
];
const RANGE_QUERY: Record<string, string> = { "1": "today", "7": "7", "30": "30" };

const nodeTone = (s: string): Tone => (s === "online" ? "ok" : s === "offline" ? "bad" : "off");
const nodeLabel = (s: string) => (s === "online" ? "在线" : s === "offline" ? "离线" : s === "disabled" ? "已停用" : s);


type Attention = { key: string; tone: Tone; text: string; to: string; action: string };
const DISK_WARN = 75;
const DISK_BAD = 90;
const MEM_BAD = 90;

const pctOf = (v?: number | null) => (v === null || v === undefined ? null : v);
function ResMeter({ v }: { v?: number | null }) {
  const p = pctOf(v);
  return p === null ? <span className="faint">—</span> : <Meter value={p} fill />;
}

export default function OverviewPage() {
  const { token } = useAuth();
  const navigate = useNavigate();
  const t = token || "";
  const [days, setDays] = usePersistedState("overview.days", "7");
  const [tick, setTick] = useState(0);
  const [sample, setSample] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (!document.hidden) setSample((value) => value + 1);
    }, 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const nodeRevision = useAdminRevision(token, "nodes");
  const operatorRevision = useAdminRevision(token, "operators");
  const teamRevision = useAdminRevision(token, "team-spaces");
  const settingsRevision = useAdminRevision(token, "settings", "model-catalog");
  const releaseRevision = useAdminRevision(token, "releases");
  const logRevision = useAdminRevision(token, "client-logs");
  const engineRevision = useAdminRevision(token, "engine-updates", "nodes");
  const deploymentRevision = useAdminRevision(token, "node-deployments");
  const complianceRevision = useAdminRevision(token, "compliance");
  const usageRevision = useAdminRevision(token, "usage");

  const n = Number(days) || 7;
  const start = addDaysISO(todayISO(), -(n - 1));
  const end = todayISO();
  const rangeLabel = RANGES.find((r) => r.value === days)?.label || "";

  const nodes = useBlock(() => listNodes(t), [t], tick + sample + nodeRevision);
  const operators = useBlock(() => listOperators(t), [t], tick + operatorRevision);
  const teams = useBlock(() => listTeamSpaces(t), [t], tick + teamRevision);
  const usage = useBlock(() => rpc<UsageData>(t, "admin_usage_overview", { days: n, start_date: start, end_date: end }), [t, n, end], tick + usageRevision);
  const pw = prevWindow(start, end);
  const prevUsage = useBlock(() => rpc<UsageData>(t, "admin_usage_overview", { days: pw.days, start_date: pw.start, end_date: pw.end }), [t, n, end], tick);
  const settings = useBlock(() => getGlobalControlSettings(t, false), [t], tick + settingsRevision);
  const releases = useBlock(() => listClientReleases(t), [t], tick + releaseRevision);
  const clientLogs = useBlock(() => listClientLogs(t, { limit: 200 }), [t], tick + logRevision);
  const engineVers = useBlock(() => getEngineNodeVersions(t), [t], tick + engineRevision);
  // 最新版本走控制面缓存，不强制联网查
  const latestEng = useBlock(() => checkEngineUpdates(t, false), [t], tick + engineRevision);
  // 运行中会话：只读各在线节点的心跳快照（不传 refresh，零节点 probe）。
  const sessions = useBlock<SessionData>(
    async () => {
      const online = (nodes.data ?? []).filter((x) => x.status === "online");
      const snaps = await Promise.allSettled(online.map((x) => getNodeRuntimeSnapshot(t, x.id)));
      const out: SessionData = { claude: 0, codex: 0, codexKnown: false, failed: 0, byNode: {} };
      snaps.forEach((s, idx) => {
        const id = online[idx].id;
        if (s.status !== "fulfilled") {
          out.failed += 1;
          out.byNode[id] = null;
          return;
        }
        let count = 0;
        for (const [i, raw] of list(s.value, "operators").entries()) {
          for (const e of normalizeUser(raw, i).engines) {
            if (e.key !== "claude" && e.key !== "codex") continue;
            if (e.key === "codex" && e.sessionsAvailable) out.codexKnown = true;
            out[e.key] += e.sessionCount ?? 0;
            count += e.sessionCount ?? 0;
          }
        }
        out.byNode[id] = count;
      });
      return out;
    },
    [t, nodes.data],
    tick,
  );

  const deployments = useBlock(() => getNodeDeployment(t).then(result => result.jobs.filter(job => !["succeeded", "cleaned", "stopped"].includes(job.status))), [t], tick + deploymentRevision);
  const compliance = useBlock(
    () => rpc<{ per_operator?: { recent_hits: number }[] }>(t, "admin_compliance_overview", { days: 7 }).then((d) => (d.per_operator || []).reduce((a, r) => a + (r.recent_hits || 0), 0)),
    [t, end],
    tick + sample + complianceRevision,
  );

  const blocks = [nodes, operators, teams, usage, sessions, deployments, compliance];
  const lastAt = Math.max(0, ...blocks.map((b) => b.at));
  const refresh = useCallback(() => setTick((x) => x + 1), []);

  const nodeList = nodes.data || [];
  // 数字员工的启停以团队侧为准：users 行没停，但团队里归档了的不算活跃；档案已随空间删除的也不算。
  const activeHumans = (operators.data || []).filter((x) => x.kind !== "ai" && x.active).length;
  const activeAi = (operators.data || []).filter((x) => x.kind === "ai" && x.active && x.employee?.state === "active").length;
  const spaceList = teams.data || [];
  const spaceTotals = {
    employees: spaceList.reduce((a, s) => a + s.employee_count, 0),
    runs: spaceList.reduce((a, s) => a + s.runs_7d, 0),
    failed: spaceList.reduce((a, s) => a + s.failed_runs_7d, 0),
    risky: spaceList.filter((s) => s.no_active_owner || s.stuck_employee_count > 0).length,
  };
  // 待处理：只列要管理员动手的事；严重的排前面。读不到的块单独列一条，免得「一切正常」是假的。
  const attention = useMemo(() => {
    const out: Attention[] = [];
    const pending = deployments.data?.length || 0;
    if (pending) out.push({ key: "reg", tone: "warn", text: `${pending} 个节点部署需要处理`, to: "/nodes", action: "去处理" });
    for (const nd of nodes.data || []) {
      const to = `/nodes/${encodeURIComponent(nd.id)}`;
      if (nd.status === "offline") out.push({ key: `off:${nd.id}`, tone: "bad", text: `${nd.name} 离线`, to, action: "查看" });
      const disk = nd.resource?.disk_percent;
      if (disk != null && disk > DISK_WARN)
        out.push({ key: `disk:${nd.id}`, tone: disk > DISK_BAD ? "bad" : "warn", text: `${nd.name} 磁盘已用 ${Math.round(disk)}%`, to, action: "查看" });
      const mem = nd.resource?.memory_percent;
      if (mem != null && mem > MEM_BAD) out.push({ key: `mem:${nd.id}`, tone: "bad", text: `${nd.name} 内存已用 ${Math.round(mem)}%`, to, action: "查看" });
    }
    if (sessions.data?.failed) out.push({ key: "snap", tone: "warn", text: `${sessions.data.failed} 台在线节点读不到运行状态`, to: "/nodes", action: "查看" });
    const failed = (teams.data || []).reduce((a, s) => a + s.failed_runs_7d, 0);
    if (failed) out.push({ key: "runs", tone: "bad", text: `近 7 天团队任务运行失败 ${failed} 次`, to: "/teams", action: "查看" });
    const risky = (teams.data || []).filter((s) => s.no_active_owner || s.stuck_employee_count > 0).length;
    if (risky) out.push({ key: "risky", tone: "warn", text: `${risky} 个团队空间缺少可用的所有者或有数字员工无法启动`, to: "/teams", action: "查看" });
    if (compliance.data) out.push({ key: "comp", tone: "warn", text: `近 7 天合规规则命中 ${compliance.data} 次`, to: "/compliance", action: "去审查" });
    const unread = [
      [nodes, "节点"],
      [teams, "团队空间"],
      [deployments, "节点部署"],
      [compliance, "合规审查"],
    ] as const;
    for (const [b, name] of unread) if (!b.data && b.err) out.push({ key: `err:${name}`, tone: "off", text: `${name}读取失败：${b.err}`, to: "", action: "" });
    const rank: Record<Tone, number> = { bad: 0, warn: 1, info: 2, off: 3, ok: 4 };
    return out.sort((a, b) => rank[a.tone] - rank[b.tone]);
  }, [deployments, nodes, sessions, teams, compliance]);
  const attentionLoading = [deployments, nodes, teams, compliance].some((b) => b.loading && !b.data && !b.err);
  const [rankTab, setRankTab] = usePersistedState<"account" | "model">("overview.rank", "account");
  const usageTo = (tab: string) => `/usage?range=${RANGE_QUERY[days] || "7"}&tab=${tab}`;

  // ---- 服务链路：每一段的状态和原因 ----
  const chain = useMemo<ChainStage[]>(() => {
    const rel = releases.data;
    const ups = clientLogs.data?.uploads || [];
    const weekAgo = Date.now() - 7 * 86400000;
    const recent = ups.filter((u) => (u.receivedAt || 0) >= weekAgo);
    const crashes = recent.filter((u) => u.crashToken || u.crashAtMs);
    const crashUsers = new Set(crashes.map((u) => u.operator || u.deviceId)).size;
    const client: ChainStage = {
      key: "client",
      name: "桌面客户端",
      icon: <IcoLaptop />,
      tone: !rel && releases.err ? "off" : crashes.length ? "warn" : rel?.current_version ? "ok" : "warn",
      state: rel?.current_version ? `v${rel.current_version}` : releases.err ? "读不到" : rel ? "没有已发布版本" : "…",
      facts: [
        clientLogs.data ? (crashes.length ? `近 7 天 ${crashes.length} 次崩溃 · ${crashUsers} 人` : `近 7 天没有崩溃上报`) : clientLogs.err ? "日志上报读不到" : "…",
        clientLogs.data ? `${recent.length} 份日志上报` : "",
      ].filter(Boolean),
      to: crashes.length ? "/logs" : "/client-releases",
    };
    const st = settings.data;
    const pending = (st?.sync?.nodes || []).filter((n) => n.status !== "applied");
    const cp: ChainStage = {
      key: "cp",
      name: "控制面",
      icon: <IcoCP />,
      tone: !st ? (settings.err ? "warn" : "off") : !st.public_base_url || pending.length ? "warn" : "ok",
      state: "在线",
      facts: st
        ? [
            st.public_base_url ? `对外 ${st.public_base_url.replace(/^https?:\/\//, "")}` : "还没配对外地址，客户端连不上",
            pending.length ? `${pending.map((n) => n.node_id).join("、")} 还没拿到最新设置` : `设置已同步到 ${(st.sync?.nodes || []).length} 台节点`,
          ]
        : [settings.err ? `设置读不到：${settings.err}` : "…"],
      to: "/settings",
    };
    const list = nodes.data || [];
    const online = list.filter((x) => x.status === "online");
    const worstDisk = online.reduce<ControlPlaneNode | null>((a, x) => ((x.resource?.disk_percent ?? -1) > (a?.resource?.disk_percent ?? -1) ? x : a), null);
    const sess = sessions.data ? sessions.data.claude + sessions.data.codex : null;
    const node: ChainStage = {
      key: "node",
      name: "执行节点",
      icon: <IcoNodes />,
      tone: !nodes.data ? "off" : !list.length || online.length < list.length ? "bad" : (worstDisk?.resource?.disk_percent ?? 0) > DISK_WARN ? "warn" : "ok",
      state: nodes.data ? `${online.length}/${list.length} 在线` : "…",
      facts: nodes.data
        ? [
            online.length < list.length ? `离线：${list.filter((x) => x.status !== "online").map((x) => x.name).join("、")}` : worstDisk?.resource?.disk_percent != null ? `最满磁盘 ${Math.round(worstDisk.resource.disk_percent)}%（${worstDisk.name}）` : "资源未上报",
            sess !== null ? `${sess} 个会话在跑` : "",
          ].filter(Boolean)
        : [nodes.err || "…"],
      to: "/nodes",
    };
    const vers = engineVers.data?.nodes || {};
    const latest = latestEng.data?.versions || {};
    const behind = (["claude", "codex"] as const).map((e) => ({ e, n: Object.values(vers).filter((v) => latest[e] && v[e] && v[e] !== latest[e]).length }));
    const installed = (e: "claude" | "codex") => [...new Set(Object.values(vers).map((v) => v[e]).filter(Boolean))].join(" / ") || "—";
    const lag = behind.filter((b) => b.n > 0);
    const engine: ChainStage = {
      key: "engine",
      name: "引擎",
      icon: <IcoEngine />,
      tone: !engineVers.data ? "off" : lag.length ? "warn" : "ok",
      state: engineVers.data ? `Claude ${installed("claude")}` : "…",
      facts: engineVers.data
        ? [`Codex ${installed("codex")}`, lag.length ? lag.map((b) => `${b.e === "claude" ? "Claude" : "Codex"} ${b.n} 台落后于 ${latest[b.e]}`).join("；") : latestEng.data ? "都是最新版" : "最新版本还没查到"]
        : [engineVers.err || "…"],
      to: "/upgrades",
    };
    const cats = MODEL_ENGINES.map((e) => ({ e, meta: engineCatalogMeta(st, e), n: st ? engineCatalogView(st, e).models.length : 0, mode: savedAuthModes(st)[e] }));
    const broken = cats.filter((c) => c.meta.last_error || !c.n);
    const gw: ChainStage = {
      key: "gw",
      name: "模型",
      icon: <IcoGateway />,
      tone: !st ? "off" : broken.length === cats.length ? "bad" : broken.length || cats.some((c) => c.meta.stale) ? "warn" : "ok",
      state: !st ? "…" : `${cats.reduce((a, c) => a + c.n, 0)} 个模型`,
      facts: st
        ? cats.map((c) => `${MODEL_ENGINE_LABELS[c.e]} · ${c.mode === "gateway" ? "走网关" : "走订阅"}${c.meta.last_error ? ` · 拉目录失败：${c.meta.last_error}` : !c.n ? " · 目录是空的" : c.meta.stale ? " · 目录过期" : ""}`)
        : [settings.err || "…"],
      to: "/models",
    };
    return [client, cp, node, engine, gw];
  }, [releases, clientLogs, settings, nodes, sessions, engineVers, latestEng]);

  const prevOps = useMemo(() => new Map((prevUsage.data?.per_operator || []).map((r) => [r.operator, r.total_tokens || 0])), [prevUsage.data]);
  const prevModels = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of prevUsage.data?.models || []) m.set(r.model, (m.get(r.model) || 0) + (r.total_tokens || 0));
    return m;
  }, [prevUsage.data]);
  const tokenTotal = fmtParts(usage.data?.totals?.total_tokens || 0);


  // 模型占比：同名模型合并（跨引擎），前 8 个 + 其他
  const modelShare = useMemo(() => {
    const byName = new Map<string, { name: string; engine: string; tokens: number; cost: number }>();
    for (const m of usage.data?.models || []) {
      const cur = byName.get(m.model) || { name: m.model, engine: m.engine, tokens: 0, cost: 0 };
      cur.tokens += m.total_tokens || 0;
      cur.cost += m.total_cost_usd || 0;
      byName.set(m.model, cur);
    }
    const rows = [...byName.values()].sort((a, b) => b.tokens - a.tokens);
    const total = rows.reduce((s, r) => s + r.tokens, 0);
    const head = rows.slice(0, 8);
    const rest = rows.slice(8).reduce((s, r) => s + r.tokens, 0);
    return { total, rows: rest > 0 ? [...head, { name: "其他", engine: "", tokens: rest, cost: rows.slice(8).reduce((a, r) => a + r.cost, 0) }] : head };
  }, [usage.data]);

  const cols: Col<ControlPlaneNode>[] = [
    { key: "name", label: "节点", w: "0.9fr", render: (n) => <div className="name"><div className="t"><b>{n.name}</b></div></div> },
    { key: "status", label: "状态", w: "72px", render: (n) => <StatusDot tone={nodeTone(n.status)}>{nodeLabel(n.status)}</StatusDot> },
    { key: "cpu", label: "CPU", w: "1fr", render: (n) => <ResMeter v={n.resource?.cpu_percent} /> },
    { key: "mem", label: "内存", w: "1fr", render: (n) => <ResMeter v={n.resource?.memory_percent} /> },
    { key: "disk", label: "磁盘", w: "1fr", render: (n) => <ResMeter v={n.resource?.disk_percent} /> },
    { key: "users", label: "账号", w: "44px", align: "r", render: (n) => <span className="c r num">{n.users_count ?? "—"}</span> },
    {
      key: "sess",
      label: "会话",
      w: "44px",
      align: "r",
      render: (n) => {
        const v = sessions.data?.byNode[n.id];
        return <span className="c r num">{v === undefined || v === null ? "—" : v}</span>;
      },
    },
    { key: "hb", label: "心跳", w: "64px", align: "r", render: (n) => <span className="c r"><RelTime value={n.last_heartbeat_at} /></span> },
  ];

  return (
    <>
      <PageHeader
        title="概览"
        busy={blocks.some((b) => b.loading) && lastAt > 0}
        actions={
          <>
            <Segmented value={days} onChange={setDays} options={RANGES} />
            <button type="button" className="icon-btn" title="刷新" onClick={refresh}>
              <IconRefresh />
            </button>
          </>
        }
      />
      <PageBody>
        <section className="card ov-chain" aria-label="服务链路">
          <header className="ov-chain-head">
            <div>
              <h2>{attentionLoading ? "正在检查…" : attention.length ? `有 ${attention.length} 件事要处理` : "暂无待处理告警"}</h2>
            </div>
            <span className="hero-sub">{lastAt ? `更新于 ${new Date(lastAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false })}` : "加载中"}</span>
          </header>
          <ServiceChain stages={chain} />
          {attention.length > 0 && (
            <div className="hero-chips ov-chain-todo">
              {attention.map((a) =>
                a.to ? (
                  <Link key={a.key} className={`tag ${a.tone} link-tag`} to={a.to}>
                    {a.text}
                    <span className="tag-go">{a.action} →</span>
                  </Link>
                ) : (
                  <span key={a.key} className={`tag ${a.tone}`}>{a.text}</span>
                ),
              )}
            </div>
          )}
        </section>

        <Stats>
          <Stat
            icon={<IconUsers />}
            label="活跃账号"
            value={operators.data ? activeHumans + activeAi : "—"}
            sub={operators.data ? `真人 ${activeHumans} · 数字员工 ${activeAi}` : operators.err ? "读取失败" : "加载中"}
            onClick={() => navigate("/operators")}
          />
          <Stat
            icon={<IconLayers />}
            tone={spaceTotals.failed ? "bad" : spaceTotals.risky ? "warn" : undefined}
            label="团队空间"
            value={teams.data ? spaceList.length : "—"}
            sub={teams.data ? <>{spaceTotals.employees} 员工 · 7 天运行 {spaceTotals.runs}{spaceTotals.failed > 0 && <> <span className="tag bad">{spaceTotals.failed} 次失败</span></>}{!spaceTotals.failed && spaceTotals.risky > 0 && <> <span className="tag warn">{spaceTotals.risky} 个有风险</span></>}</> : teams.err ? "读取失败" : "加载中"}
            onClick={() => navigate("/teams")}
          />
          <Stat
            icon={<IconUsage />}
            label={`Token · ${rangeLabel}`}
            value={usage.data ? tokenTotal.num : "—"}
            unit={usage.data ? tokenTotal.unit : undefined}
            sub={usage.data ? <Delta value={pctChange(usage.data.totals?.total_tokens || 0, prevUsage.data?.totals?.total_tokens)} /> : usage.err ? "读取失败" : "加载中"}
            onClick={() => navigate(`/usage?range=${RANGE_QUERY[days] || "7"}`)}
          />
          <Stat
            icon={<IconSpark />}
            label="运行中会话"
            value={sessions.data ? sessions.data.claude + sessions.data.codex : "—"}
            sub={sessions.data ? `Claude ${sessions.data.claude} · Codex ${sessions.data.codexKnown ? sessions.data.codex : "不可用"}` : sessions.err ? "读取失败" : "加载中"}
            onClick={() => navigate("/nodes")}
          />
        </Stats>

        <div className="ov-main">
          <DataGrid
            title="节点健康"
            actions={<Link className="link" to="/nodes">全部节点</Link>}
            cols={cols}
            rows={nodeList}
            rowKey={(n) => n.id}
            rowTo={(n) => `/nodes/${encodeURIComponent(n.id)}`}
            loading={nodes.loading && !nodes.data}
            empty={nodes.err ? `读取失败：${nodes.err}` : "尚未注册 Execution Node"}
            minWidth={620}
          />
          <RankCard
            title={`Token 消耗排行 · ${rangeLabel}`}
            empty={usage.err ? `读取失败：${usage.err}` : usage.data ? "所选范围内暂无用量" : "加载中…"}
            actions={
              <>
                <Segmented value={rankTab} onChange={setRankTab} options={[{ value: "account", label: "账号" }, { value: "model", label: "模型" }]} />
                <Link className="link" to={usageTo(rankTab)}>明细</Link>
              </>
            }
            items={
              rankTab === "account"
                ? (usage.data?.per_operator || []).map((r) => ({ key: r.operator, name: r.operator, sub: `${r.turns || 0} 轮`, tokens: r.total_tokens || 0, cost: r.total_cost_usd || 0, prev: prevUsage.data ? prevOps.get(r.operator) || 0 : undefined }))
                : modelShare.rows.map((m) => ({ key: m.name, name: m.name, sub: m.engine ? engineLabel(m.engine) : "", tokens: m.tokens, cost: m.cost, prev: prevUsage.data ? prevModels.get(m.name) || 0 : undefined }))
            }
          />
        </div>
      </PageBody>
    </>
  );
}
