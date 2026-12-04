import { useMemo, useState } from "react";
import { bytes, dotTone, list, normalizeUser } from "../../components/nodeResources";
import { nodeStatus } from "../../components/NodeSelect";
import { CardGrid, EmptyState, GroupTitle, Meter, RelTime, Ring, Segmented, Stat, Stats, StatusDot, Toolbar, usePersistedState } from "../../components/ui";
import { IconBox, IconLayers, IconPlus, IconSearch, IconServer, IconUsers } from "../../icons";
import { cpuOf, nodeCounts, ratio, snapshotStale, system, type NodeRow, type Versions } from "./shared";

type SortKey = "name" | "status" | "cpu" | "memory" | "disk" | "users" | "sessions" | "heartbeat";
const COLUMNS: Array<{ key: SortKey; label: string; right?: boolean }> = [
  { key: "name", label: "节点" }, { key: "status", label: "状态" }, { key: "cpu", label: "CPU" }, { key: "memory", label: "内存" },
  { key: "disk", label: "磁盘" }, { key: "users", label: "账号", right: true }, { key: "sessions", label: "会话", right: true }, { key: "heartbeat", label: "最后心跳" },
];

function Usage({ value, title }: { value: number | null; title?: string }) {
  return value === null ? <span className="faint">不可用</span> : <span title={title || undefined}><Meter value={value} fill /></span>;
}

function BarUsage({ value, title }: { value: number | null; title?: string }) {
  return value === null ? <span className="faint">不可用</span> : <span title={title || undefined}><Meter value={value} /></span>;
}

/** 节点列表页正文：指标带 → 搜索 → 节点卡片墙（按在线 / 不在线分段）或节点表（点表头排序），点一台进详情。 */
export default function NodeOverview({
  rows, latest, versions, loading, onSelect, onCreate,
}: {
  rows: NodeRow[]; latest: Record<string, string>; versions: Versions; loading: boolean;
  onSelect: (id: string) => void; onCreate: () => void;
}) {
  const [filter, setFilter] = useState("");
  const [sort, setSort] = usePersistedState<{ key: SortKey; dir: "asc" | "desc" }>("nodes:sort", { key: "name", dir: "asc" });
  const [view, setView] = usePersistedState<"cards" | "table">("nodes:view", "cards");
  const data = useMemo(() => rows.map((row) => {
    const host = system(row); const counts = nodeCounts(row);
    return { row, status: nodeStatus(row.node), host, counts, mem: ratio(host, "memory"), disk: ratio(host, "disk"), cpu: cpuOf(host) };
  }), [rows]);
  const shown = useMemo(() => {
    const query = filter.trim().toLowerCase();
    return query ? data.filter(({ row }) => `${row.node.name} ${row.node.public_url || ""} ${row.node.id}`.toLowerCase().includes(query)) : data;
  }, [data, filter]);
  const sorted = useMemo(() => {
    const value = (item: (typeof data)[number]): string | number => {
      switch (sort.key) {
        case "name": return item.row.node.name.toLocaleLowerCase();
        case "status": return item.status.tone === "ok" ? 0 : 1;
        case "cpu": return item.cpu ?? -1;
        case "memory": return item.mem.value ?? -1;
        case "disk": return item.disk.value ?? -1;
        case "users": return item.counts.users;
        case "sessions": return item.counts.sessions;
        default: return item.row.node.last_heartbeat_at ? new Date(item.row.node.last_heartbeat_at).getTime() || 0 : 0;
      }
    };
    return [...shown].sort((a, b) => {
      const left = value(a), right = value(b);
      const result = typeof left === "string" ? left.localeCompare(String(right), "zh-CN") : Number(left) - Number(right);
      return sort.dir === "asc" ? result : -result;
    });
  }, [shown, sort]);
  const totals = useMemo(() => data.reduce((acc, item) => ({
    online: acc.online + (item.status.tone === "ok" ? 1 : 0), users: acc.users + item.counts.users, sessions: acc.sessions + item.counts.sessions, processes: acc.processes + item.counts.processes,
    memUsed: acc.memUsed + (item.mem.used ?? 0), memTotal: acc.memTotal + (item.mem.total ?? 0),
  }), { online: 0, users: 0, sessions: 0, processes: 0, memUsed: 0, memTotal: 0 }), [data]);
  const head = (column: (typeof COLUMNS)[number]) => <button type="button" className="sortb" onClick={() => setSort({ key: column.key, dir: sort.key === column.key && sort.dir === "asc" ? "desc" : "asc" })}>
    {column.label}{sort.key === column.key ? (sort.dir === "asc" ? " ↑" : " ↓") : ""}
  </button>;
  const engineCell = (nodeId: string, engine: "claude" | "codex", name: string) => {
    const installed = versions[nodeId]?.[engine];
    const stale = !!installed && !!latest[engine] && installed !== latest[engine];
    return <span className="nw-ver">{name} <span className="mono">{installed || "—"}</span>{stale && <span className="nw-upd">可更新</span>}</span>;
  };

  const stats = <Stats>
    <Stat icon={<IconServer />} tone={totals.online === rows.length ? "ok" : "warn"} label="在线节点" value={totals.online} unit={`/ ${rows.length}`} viz={<Ring value={rows.length ? (totals.online / rows.length) * 100 : 0} tone={totals.online === rows.length ? "ok" : "warn"} label={`${rows.length ? Math.round((totals.online / rows.length) * 100) : 0}%`} />} />
    <Stat icon={<IconUsers />} label="账号" value={totals.users} />
    <Stat icon={<IconLayers />} label="活动会话" value={totals.sessions} sub={`Agent 进程 ${totals.processes}`} />
    <Stat icon={<IconBox />} label="内存合计" value={totals.memTotal ? bytes(totals.memUsed) : "—"} sub={totals.memTotal ? `共 ${bytes(totals.memTotal)}` : "不可用"} viz={totals.memTotal ? <Ring value={(totals.memUsed / totals.memTotal) * 100} label={`${Math.round((totals.memUsed / totals.memTotal) * 100)}%`} /> : undefined} />
  </Stats>;
  if (!rows.length) {
    return <>
      <EmptyState loading={loading}>
        <p>尚未注册 Execution Node</p>
        <button type="button" onClick={onCreate}><IconPlus />添加节点</button>
      </EmptyState>
    </>;
  }
  return <>
    {stats}
    <Toolbar end={<>
      <span className="toolbar-count">共 {rows.length} 台{shown.length !== rows.length ? ` · 匹配 ${shown.length} 台` : ""}</span>
      <Segmented value={view} onChange={setView} options={[{ value: "cards", label: "卡片" }, { value: "table", label: "表格" }]} />
    </>}>
      <div className="input">
        <IconSearch className="ic" />
        <input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="搜索节点名或地址" aria-label="搜索节点" />
      </div>
    </Toolbar>
    {view === "cards" ? <div className="nodes-split">
      <div className="nodes-split-main"><NodeCards items={sorted} engineCell={engineCell} onSelect={onSelect} /></div>
      <CapacityAside items={data} latest={latest} versions={versions} pending={0} memUsed={totals.memUsed} memTotal={totals.memTotal} processes={totals.processes} onSelect={onSelect} />
    </div> : <div className="ltable">
      <table>
        <thead><tr>{COLUMNS.map((column) => <th key={column.key} className={column.right ? "r" : undefined}>{head(column)}</th>)}<th>引擎版本</th></tr></thead>
        <tbody>
          {sorted.map(({ row, status, cpu, mem, disk, counts }) => <tr key={row.node.id} className={`clickable${status.tone === "ok" ? "" : " off"}`} onClick={() => onSelect(row.node.id)}>
            <td>
              <div className="cell-main"><b>{row.node.name}</b></div>
              <div className="cell-sub mono">{row.node.public_url || "未配置公开地址"}</div>
            </td>
            <td>
              <StatusDot tone={dotTone(status.tone)}>{status.label}</StatusDot>
              {snapshotStale(row) && <div className="nw-sub" title="超过 30 秒没更新，点页头「立即采集」重新拉取">快照已过期</div>}
              {row.error && <div className="nw-sub bad" title={row.error}>采集失败：{row.error.slice(0, 40)}</div>}
            </td>
            <td><Usage value={cpu} /></td>
            <td><Usage value={mem.value} title={mem.text} /></td>
            <td><Usage value={disk.value} title={disk.text} /></td>
            <td className="r">{counts.users}</td>
            <td className="r">{counts.sessions}</td>
            <td><RelTime value={row.node.last_heartbeat_at} /></td>
            <td>{engineCell(row.node.id, "claude", "Claude")}<br />{engineCell(row.node.id, "codex", "Codex")}</td>
          </tr>)}
        </tbody>
      </table>
      {!shown.length && <EmptyState>没有匹配的节点</EmptyState>}
    </div>}
  </>;
}

type NodeItem = { row: NodeRow; status: ReturnType<typeof nodeStatus>; cpu: number | null; mem: ReturnType<typeof ratio>; disk: ReturnType<typeof ratio>; counts: ReturnType<typeof nodeCounts> };

const DISK_WARN = 75;

/** 卡片视图右侧的「容量与风险」：全站资源合计、磁盘最满的节点、要处理的风险（离线 / 磁盘紧 / 快照过期 / 引擎可更新 / 待批准）。只用列表里已有的数据。 */
function CapacityAside({ items, latest, versions, pending, memUsed, memTotal, processes, onSelect }: {
  items: NodeItem[]; latest: Record<string, string>; versions: Versions; pending: number; memUsed: number; memTotal: number; processes: number; onSelect: (id: string) => void;
}) {
  const online = items.filter((item) => item.status.tone === "ok");
  const cpus = online.map((item) => item.cpu).filter((v): v is number => v !== null);
  const cpuAvg = cpus.length ? cpus.reduce((a, b) => a + b, 0) / cpus.length : null;
  const fullest = [...items].filter((item) => item.disk.value !== null).sort((a, b) => (b.disk.value ?? 0) - (a.disk.value ?? 0))[0];
  const outdated = items.reduce((n, { row }) => n + (["claude", "codex"] as const).filter((e) => {
    const installed = versions[row.node.id]?.[e];
    return !!installed && !!latest[e] && installed !== latest[e];
  }).length, 0);
  const risks: { key: string; tone: "bad" | "warn"; text: string; id?: string }[] = [];
  for (const item of items) {
    const name = item.row.node.name;
    if (item.status.tone !== "ok") risks.push({ key: `off:${item.row.node.id}`, tone: "bad", text: `${name} ${item.status.label}`, id: item.row.node.id });
    if ((item.disk.value ?? 0) > DISK_WARN) risks.push({ key: `disk:${item.row.node.id}`, tone: (item.disk.value ?? 0) > 90 ? "bad" : "warn", text: `${name} 磁盘已用 ${Math.round(item.disk.value ?? 0)}%`, id: item.row.node.id });
    if (snapshotStale(item.row)) risks.push({ key: `stale:${item.row.node.id}`, tone: "warn", text: `${name} 快照已过期`, id: item.row.node.id });
  }
  if (outdated) risks.push({ key: "eng", tone: "warn", text: `${outdated} 个引擎可更新` });
  if (pending) risks.push({ key: "reg", tone: "warn", text: `${pending} 个节点等待批准接入` });
  return <aside className="card nodes-aside">
    <h3>容量</h3>
    <div className="nodes-cap">
      <div className="ent-meter"><span>CPU</span>{cpuAvg === null ? <span className="faint">不可用</span> : <Meter value={cpuAvg} />}</div>
      <div className="ent-meter"><span>内存</span>{memTotal ? <Meter value={(memUsed / memTotal) * 100} /> : <span className="faint">不可用</span>}</div>
      {fullest && <div className="ent-meter"><span>磁盘</span><Meter value={fullest.disk.value ?? 0} /></div>}
    </div>
    <dl className="nodes-facts">
      <div><dt>在线节点平均 CPU</dt><dd>{cpuAvg === null ? "—" : `${Math.round(cpuAvg)}%`}</dd></div>
      <div><dt>内存合计</dt><dd>{memTotal ? `${bytes(memUsed)} / ${bytes(memTotal)}` : "—"}</dd></div>
      <div><dt>磁盘最满</dt><dd>{fullest ? `${fullest.row.node.name} · ${Math.round(fullest.disk.value ?? 0)}%` : "—"}</dd></div>
      <div><dt>Agent 进程</dt><dd>{processes}</dd></div>
    </dl>
    <h3>风险 {risks.length > 0 && <span className="tag warn">{risks.length}</span>}</h3>
    {risks.length ? <ul className="nodes-risks">
      {risks.map((r) => <li key={r.key}>{r.id ? <button type="button" className="nodes-risk" onClick={() => onSelect(r.id!)}><StatusDot tone={r.tone}>{r.text}</StatusDot><span className="faint">查看 →</span></button> : <span className="nodes-risk"><StatusDot tone={r.tone}>{r.text}</StatusDot></span>}</li>)}
    </ul> : <p className="nodes-calm"><StatusDot tone="ok">没有要处理的风险</StatusDot></p>}
  </aside>;
}

/** 节点上的「住户」：磁盘条按账号分段（前 4 个单列、其余合并），再是系统和其他文件、空余；下面一排头像，正在跑会话的带绿圈；按人均占用估还能放几个人。 */
function Tenants({ row, disk }: { row: NodeRow; disk: ReturnType<typeof ratio> }) {
  const users = list(row.snapshot, "operators").map(normalizeUser).sort((a, b) => (b.diskUsed ?? 0) - (a.diskUsed ?? 0));
  if (!users.length) return <p className="tn-none">还没有账号住在这台节点上</p>;
  const total = disk.total ?? 0;
  const used = disk.used ?? 0;
  const acct = users.reduce((a, u) => a + (u.diskUsed ?? 0), 0);
  const top = users.slice(0, 4).filter((u) => (u.diskUsed ?? 0) > 0);
  const restBytes = acct - top.reduce((a, u) => a + (u.diskUsed ?? 0), 0);
  const sys = Math.max(0, used - acct);
  const free = Math.max(0, total - used);
  const w = (v: number) => (total ? `${(v / total) * 100}%` : "0%");
  const avg = acct / users.length;
  const room = avg > 0 && free > 0 ? Math.floor(free / avg) : null;
  const running = users.filter((u) => (u.sessionCount ?? 0) > 0);
  return (
    <div className="tn">
      <div className="tn-head">
        <span>磁盘被谁占着</span>
        <span className="faint">{total ? `${bytes(used)} / ${bytes(total)}` : "总量未上报"}</span>
      </div>
      {total > 0 && (
        <div className="tn-bar" role="img" aria-label="磁盘按账号分段">
          {top.map((u, i) => <i key={u.id} className={`a${i + 1}`} style={{ width: w(u.diskUsed ?? 0) }} title={`${u.name}：${bytes(u.diskUsed ?? 0)}`} />)}
          {restBytes > 0 && <i className="rest" style={{ width: w(restBytes) }} title={`其他 ${users.length - top.length} 个账号：${bytes(restBytes)}`} />}
          <i className="sys" style={{ width: w(sys) }} title={`系统和其他文件：${bytes(sys)}`} />
        </div>
      )}
      <ul className="tn-rows">
        {top.slice(0, 3).map((u, i) => (
          <li key={u.id}>
            <i className={`a${i + 1}`} />
            <span className="tn-n">{u.name}{(u.sessionCount ?? 0) > 0 && <em className="tn-run">在跑 {u.sessionCount}</em>}</span>
            <span className="tn-b">{bytes(u.diskUsed ?? 0)}</span>
            <span className="tn-p">{total ? `${(((u.diskUsed ?? 0) / total) * 100).toFixed(1)}%` : ""}</span>
          </li>
        ))}
        {users.length > 3 && (
          <li className="faint">
            <i className="rest" />
            <span className="tn-n">其他 {users.length - 3} 个账号</span>
            <span className="tn-b">{bytes(users.slice(3).reduce((a, u) => a + (u.diskUsed ?? 0), 0))}</span>
            <span className="tn-p" />
          </li>
        )}
        <li className="sep">
          <i className="sys" />
          <span className="tn-n">系统和其他文件</span>
          <span className="tn-b">{bytes(sys)}</span>
          <span className="tn-p">{total ? `${Math.round((sys / total) * 100)}%` : ""}</span>
        </li>
        <li>
          <i className="free" />
          <span className="tn-n">空余</span>
          <span className="tn-b">{bytes(free)}</span>
          <span className="tn-p">{total ? `${Math.round((free / total) * 100)}%` : ""}</span>
        </li>
      </ul>
      <p className="tn-note">
        {users.length} 人住着{running.length ? `，${running.length} 人在跑会话` : ""}；账号合计只占磁盘 {total ? (acct / total < 0.001 ? "不到 0.1%" : `${((acct / total) * 100).toFixed(acct / total < 0.1 ? 1 : 0)}%`) : "—"}
        {room !== null && <>，按人均 {bytes(avg)} 还能放约 {room} 人</>}
      </p>
    </div>
  );
}

/** 卡片墙：在线一段、不在线一段；每台一张卡，点卡进详情。 */
function NodeCards({ items, engineCell, onSelect }: { items: NodeItem[]; engineCell: (id: string, engine: "claude" | "codex", name: string) => JSX.Element; onSelect: (id: string) => void }) {
  if (!items.length) return <EmptyState>没有匹配的节点</EmptyState>;
  const online = items.filter((item) => item.status.tone === "ok");
  const others = items.filter((item) => item.status.tone !== "ok");
  const card = ({ row, status, cpu, mem, disk, counts }: NodeItem) => <button type="button" key={row.node.id} className={`ent${status.tone === "ok" ? "" : " dim"}`} onClick={() => onSelect(row.node.id)}>
    <div className="ent-head">
      <span className="ava"><IconServer /></span>
      <span className="ent-title"><b>{row.node.name}</b><small className="mono">{row.node.public_url || "未配置公开地址"}</small></span>
      <span className="pill"><StatusDot tone={dotTone(status.tone)}>{status.label}</StatusDot></span>
    </div>
    <div className="ent-meters">
      <div className="ent-meter"><span>CPU</span><BarUsage value={cpu} /></div>
      <div className="ent-meter"><span>内存</span><BarUsage value={mem.value} title={mem.text} /></div>
    </div>
    <Tenants row={row} disk={disk} />
    <dl className="ent-kv">
      <div><dt>账号</dt><dd>{counts.users}</dd></div>
      <div><dt>会话</dt><dd>{counts.sessions}</dd></div>
      <div><dt>Agent 进程</dt><dd>{counts.processes}</dd></div>
    </dl>
    {(snapshotStale(row) || row.error) && <div className="nw-sub bad">{row.error ? `采集失败：${row.error.slice(0, 60)}` : "快照已过期"}</div>}
    <div className="ent-foot">
      <span>心跳 <RelTime value={row.node.last_heartbeat_at} /></span>
      <span className="sp" />
      {engineCell(row.node.id, "claude", "Claude")}
      {engineCell(row.node.id, "codex", "Codex")}
    </div>
  </button>;
  return <>
    {online.length > 0 && <><GroupTitle tone="ok" title="在线" count={online.length} /><CardGrid min={300}>{online.map(card)}</CardGrid></>}
    {others.length > 0 && <><GroupTitle tone="bad" title="不在线" count={others.length} /><CardGrid min={300}>{others.map(card)}</CardGrid></>}
  </>;
}
