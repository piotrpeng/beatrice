import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { AccountLabel, accountSearchText, useAccountIndex } from "../../components/AccountLabel";
import { bytes, count, daemonTone, diskText, engineSplit, percent, pick, type UserResource } from "../../components/nodeResources";
import { EmptyState, RelTime, StatusDot, usePersistedState } from "../../components/ui";
import { IconSearch } from "../../icons";

type SortKey = "name" | "cpu" | "memory" | "processes" | "sessions" | "disk" | "daemon" | "activity";
const SORT_LABEL: Array<[SortKey, string]> = [["name", "账号"], ["daemon", "守护进程"], ["cpu", "CPU"], ["memory", "内存（PSS）"], ["processes", "进程"], ["sessions", "会话"], ["disk", "磁盘 / 配额"], ["activity", "最近活动"]];

function sortValue(user: UserResource, key: SortKey): string | number {
  switch (key) {
    case "name": return user.name.toLocaleLowerCase();
    case "cpu": return user.cpu ?? -1;
    case "memory": return user.memory ?? -1;
    case "processes": return user.processes ?? -1;
    case "sessions": return user.sessionCount ?? user.sessions.length;
    case "disk": return user.diskUsed ?? user.diskPercent ?? -1;
    case "daemon": return user.daemonsRunning;
    default: return user.activity ? new Date(user.activity).getTime() || 0 : 0;
  }
}
const NUMERIC = new Set<SortKey>(["cpu", "memory", "processes", "sessions", "disk"]);

/** 守护进程合成一格：每个引擎一个状态点 + 「停 / 运行」，悬停给完整状态。 */
function Daemons({ user }: { user: UserResource }) {
  return <span className="nw-dm" title={user.engines.map((item) => `${item.label} 守护进程${item.daemon}`).join(" · ")}>
    {user.engines.map((item) => <StatusDot key={item.key} tone={daemonTone(item.daemon)}>{item.label}</StatusDot>)}
  </span>;
}
/** 原展开明细里的「工作区磁盘占用」，悬停磁盘列时看。 */
const workspaceTitle = (user: UserResource) => user.workspaces.length
  ? user.workspaces.map((item, index) => `${pick(item, "name") || `工作区 ${index + 1}`}  ${pick(item, "path") || "不可用"}  ${bytes(pick(item, "usage_bytes"))}`).join("\n")
  : "当前没有工作区";

type Host = { cpu: number | null; memUsed: number | null; memTotal: number | null; diskUsed: number | null; diskTotal: number | null };
const SHADES = ["a1", "a2", "a3", "a4"];

/** 「账号资源占用」：CPU / 内存 / 磁盘各一条，按账号分段（前 4 个单列、其余合并），后面是系统和其他、空余。 */
function LoadMix({ users, host }: { users: UserResource[]; host: Host }) {
  const name = (u: UserResource) => u.name;
  const row = (label: string, get: (u: UserResource) => number, used: number | null, total: number | null, show: (v: number) => string) => {
    const per = users.map((u) => ({ u, v: Math.max(0, get(u)) })).filter((x) => x.v > 0).sort((a, b) => b.v - a.v);
    const acct = per.reduce((a, x) => a + x.v, 0);
    const T = total || Math.max(used || 0, acct) || 1;
    const top = per.slice(0, 4);
    const rest = acct - top.reduce((a, x) => a + x.v, 0);
    const sys = Math.max(0, (used ?? acct) - acct);
    const w = (v: number) => `${(v / T) * 100}%`;
    const lead = top[0];
    return (
      <div className="lm-row">
        <span className="lm-k">{label}</span>
        <span className="lm-bar">
          {top.map((x, i) => <i key={x.u.id} className={SHADES[i]} style={{ width: w(x.v) }} title={`${name(x.u)}：${show(x.v)}`} />)}
          {rest > 0 && <i className="rest" style={{ width: w(rest) }} title={`其他账号：${show(rest)}`} />}
          <i className="sys" style={{ width: w(sys) }} title={`系统和其他：${show(sys)}`} />
        </span>
        <span className="lm-v">{lead ? <><b>{name(lead.u)}</b> {show(lead.v)}{total ? ` · 占 ${Math.round((lead.v / T) * 100)}%` : ""}</> : <span className="faint">账号此刻都不占{label}</span>}</span>
      </div>
    );
  };
  return (
    <section className="card lm">
      <header className="lm-head">
        <div><h2>账号资源占用</h2></div>
      </header>
      <div className="lm-body">
        {row("CPU", (u) => u.cpu ?? 0, host.cpu, 100, (v) => `${v.toFixed(v < 10 ? 1 : 0)}%`)}
        {row("内存", (u) => u.memory ?? 0, host.memUsed, host.memTotal, bytes)}
        {row("磁盘", (u) => u.diskUsed ?? 0, host.diskUsed, host.diskTotal, bytes)}
      </div>
      <div className="lm-legend">
        <span><i className="a1" />占得最多的账号（越浅越少，前 4 个单列）</span>
        <span><i className="rest" />其他账号</span>
        <span><i className="sys" />系统和其他进程</span>
        <span><i className="free" />空余</span>
      </div>
    </section>
  );
}

/** 逐账号资源表：搜索、排序，点一行进账号详情。上面是「账号资源占用」。 */
export default function AccountsTab({ users, collecting, onCollect, host }: { users: UserResource[]; collecting: boolean; onCollect: () => void; host: Host }) {
  const navigate = useNavigate();
  const [sort, setSort] = usePersistedState<{ key: SortKey; dir: "asc" | "desc" }>("node-accounts:sort", { key: "cpu", dir: "desc" });
  const [filter, setFilter] = useState("");
  const accounts = useAccountIndex();
  const query = filter.trim().toLowerCase();
  const sorted = useMemo(() => {
    const base = query ? users.filter((user) => user.name.toLowerCase().includes(query) || user.id.toLowerCase().includes(query) || (accounts.get(user.id) && accountSearchText(accounts.get(user.id)!).includes(query))) : users;
    return [...base].sort((a, b) => {
      const left = sortValue(a, sort.key), right = sortValue(b, sort.key);
      const result = typeof left === "string" ? left.localeCompare(String(right), "zh-CN") : Number(left) - Number(right);
      return sort.dir === "asc" ? result : -result;
    });
  }, [users, sort, query, accounts]);
  const head = (key: SortKey, label: string) => <button type="button" className="sortb" onClick={() => setSort({ key, dir: sort.key === key && sort.dir === "desc" ? "asc" : "desc" })}>{label}{sort.key === key ? (sort.dir === "asc" ? " ↑" : " ↓") : ""}</button>;
  const sessionsOf = (user: UserResource) => engineSplit(user, (item) => (item.sessionsAvailable ? item.sessionCount ?? item.sessions.length : null), count);

  return <div className="nw-tab">
    {users.length > 0 && <LoadMix users={users} host={host} />}
    <div className="nw-bar">
      <div className="input nw-bar-search"><IconSearch className="ic" /><input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="搜索账号" aria-label="搜索账号" /></div>
      {query && <span className="nw-sub">{sorted.length} / {users.length} 个匹配</span>}
      <span className="sp" />
      <button type="button" className="secondary sm" onClick={onCollect} disabled={collecting}>{collecting ? "采集中…" : "立即采集"}</button>
    </div>
    <div className="ltable">
      <table>
        <thead><tr>{SORT_LABEL.map(([key, label]) => <th key={key} className={NUMERIC.has(key) ? "r" : undefined}>{head(key, label)}</th>)}</tr></thead>
        <tbody>
          {sorted.map((user) => {
            const to = `/operators/${encodeURIComponent(user.id)}`;
            return <tr key={user.id} className="clickable" onClick={() => navigate(to)}>
              <td className="acct"><Link className="link" to={to} onClick={(event) => event.stopPropagation()}><AccountLabel op={accounts.get(user.id)} fallback={user.name} /></Link></td>
              <td><Daemons user={user} /></td>
              <td className="r" title={engineSplit(user, (item) => item.cpu, percent)}>{percent(user.cpu)}</td>
              <td className="r" title={engineSplit(user, (item) => item.memory, bytes)}>{bytes(user.memory)}</td>
              <td className="r" title={engineSplit(user, (item) => item.processes, count)}>{count(user.processes)}</td>
              <td className="r" title={sessionsOf(user)}>{user.sessionCount === null ? "不可用" : count(user.sessionCount)}</td>
              <td className="r" title={workspaceTitle(user)}>{diskText(user)}</td>
              <td><RelTime value={user.activity} /></td>
            </tr>;
          })}
        </tbody>
      </table>
      {!users.length && <EmptyState>快照中暂无账号资源数据</EmptyState>}
      {!!users.length && !sorted.length && <EmptyState>没有匹配的账号</EmptyState>}
    </div>
  </div>;
}
