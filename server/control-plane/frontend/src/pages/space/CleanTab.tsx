// 「清理」页签：选账号（可按节点、配额占用、占用大小、多久没活动、状态、真人 / 数字员工筛）→ 勾清理项目和天数
// → 预览「账号 × 项目」可回收量、逐格取消 → 执行（直接删除）。执行后跳到清理记录看进度。
import { useEffect, useMemo, useState } from "react";
import { spaceApi, type ControlPlaneNode, type ControlPlaneOperator, type SpaceCatalogItem, type SpaceItemParams, type SpaceScanUser } from "../../api";
import { accountName, accountSearchText } from "../../components/AccountLabel";
import ConfirmDialog from "../../components/ConfirmDialog";
import { bytes, percent } from "../../components/nodeResources";
import { EmptyState, ErrorBar, Section, toast, Toolbar } from "../../components/ui";
import { IconSearch } from "../../icons";
import { defaultItems, errorText, groupedCatalog } from "./shared";

type Filters = { node: string; kind: "" | "human" | "ai"; state: "" | "active" | "inactive"; quota: string; usedGb: string; idleDays: string; q: string };
const NO_FILTERS: Filters = { node: "", kind: "", state: "", quota: "", usedGb: "", idleDays: "", q: "" };

function matches(op: ControlPlaneOperator, f: Filters): boolean {
  if (!op.home_node_id) return false;
  if (f.node && op.home_node_id !== f.node) return false;
  if (f.kind && (op.kind || "human") !== f.kind) return false;
  const active = (op.lifecycle || "active") === "active";
  if (f.state === "active" && !active) return false;
  if (f.state === "inactive" && active) return false;
  if (f.quota && !((op.disk_quota_percent ?? -1) >= Number(f.quota))) return false;
  if (f.usedGb && !((op.disk_used_bytes ?? -1) >= Number(f.usedGb) * 1024 ** 3)) return false;
  if (f.idleDays) {
    const last = op.last_session_at ? new Date(op.last_session_at).getTime() : 0;
    if (last && Date.now() - last < Number(f.idleDays) * 86400_000) return false;
  }
  return !f.q || accountSearchText(op).includes(f.q.toLowerCase());
}

export default function CleanTab({
  token,
  catalog,
  operators,
  nodes,
  initialUsers,
  initialNode,
  onStarted,
}: {
  token: string;
  catalog: SpaceCatalogItem[];
  operators: ControlPlaneOperator[];
  nodes: ControlPlaneNode[];
  initialUsers: string[];
  initialNode: string;
  onStarted: (orderId: string) => void;
}) {
  const [filters, setFilters] = useState<Filters>({ ...NO_FILTERS, node: initialNode });
  const [picked, setPicked] = useState<Set<string>>(new Set(initialUsers));
  const [items, setItems] = useState<SpaceItemParams>(() => defaultItems(catalog));
  const [scan, setScan] = useState<SpaceScanUser[] | null>(null);
  const [cells, setCells] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState(false);

  useEffect(() => { setItems(defaultItems(catalog)); }, [catalog]);
  // 从节点详情进来：默认选上这台节点的全部账号
  useEffect(() => {
    if (initialNode && !initialUsers.length) setPicked(new Set(operators.filter((op) => op.home_node_id === initialNode).map((op) => op.id)));
  }, [initialNode, initialUsers.length, operators]);

  const shown = useMemo(() => operators.filter((op) => matches(op, filters)), [operators, filters]);
  const byId = useMemo(() => new Map(operators.map((op) => [op.id, op])), [operators]);
  const nodeName = (id?: string | null) => nodes.find((n) => n.id === id)?.name || id || "-";
  const setF = (patch: Partial<Filters>) => setFilters((cur) => ({ ...cur, ...patch }));
  const togglePick = (id: string) => setPicked((cur) => { const next = new Set(cur); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const toggleItem = (item: SpaceCatalogItem) => setItems((cur) => {
    const next = { ...cur };
    if (next[item.key]) delete next[item.key];
    else next[item.key] = item.days == null ? {} : { days: item.days };
    return next;
  });
  const keys = catalog.filter((item) => items[item.key]).map((item) => item.key);
  const cellKey = (userId: string, key: string) => `${userId}\u0000${key}`;

  const preview = async () => {
    setBusy(true);
    setError("");
    try {
      const result = await spaceApi.scan(token, [...picked], items);
      setScan(result.users);
      setCells(new Set(result.users.flatMap((u) => (u.ok ? keys.filter((k) => (u.items?.[k]?.count || 0) > 0).map((k) => cellKey(u.user_id, k)) : []))));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const total = (scan || []).reduce((sum, u) => sum + keys.reduce((s, k) => s + (cells.has(cellKey(u.user_id, k)) ? u.items?.[k]?.bytes || 0 : 0), 0), 0);
  const targets = (scan || [])
    .map((u) => ({ user_id: u.user_id, items: Object.fromEntries(keys.filter((k) => cells.has(cellKey(u.user_id, k))).map((k) => [k, items[k]])) }))
    .filter((t) => Object.keys(t.items).length);

  const run = async () => {
    setConfirm(false);
    setBusy(true);
    try {
      const order = await spaceApi.clean(token, targets);
      toast(`清理单已发起：${targets.length} 个账号`);
      onStarted(order.id);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const shownPicked = shown.filter((op) => picked.has(op.id)).length;
  const hiddenPicked = picked.size - shownPicked;
  const allShownPicked = shown.length > 0 && shownPicked === shown.length;
  return (
    <>
      {error && <ErrorBar>{error}</ErrorBar>}
      {(() => {
        // 磁盘占用：按占用排的前 8 个账号，条长是占全部账号总量的比例；点一个直接勾上
        const ranked = operators.filter((op) => (op.disk_used_bytes ?? 0) > 0).sort((x, y) => (y.disk_used_bytes ?? 0) - (x.disk_used_bytes ?? 0));
        const total = ranked.reduce((acc, op) => acc + (op.disk_used_bytes ?? 0), 0);
        if (!ranked.length) return null;
        const top = ranked.slice(0, 8);
        return (
          <Section title={`账号磁盘占用（合计 ${bytes(total)}）`}>
            <ul className="sp-where">
              {top.map((op) => {
                const v = op.disk_used_bytes ?? 0;
                return (
                  <li key={op.id}>
                    <button type="button" className={picked.has(op.id) ? "on" : ""} onClick={() => togglePick(op.id)}>
                      <span className="sp-where-n">{accountName(op)}<em>{nodeName(op.home_node_id)}</em></span>
                      <span className="sp-where-track"><i style={{ width: `${Math.max(1.5, (v / (top[0].disk_used_bytes || 1)) * 100)}%` }} /></span>
                      <span className="sp-where-v">{bytes(v)}<em>{((v / total) * 100).toFixed(v / total < 0.1 ? 1 : 0)}%</em></span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </Section>
        );
      })()}
      <Section title="1. 选账号" plain>
        <Toolbar end={<span className="toolbar-count">显示 {shown.length} 个 · 已选 {picked.size} 个{hiddenPicked > 0 && `（其中 ${hiddenPicked} 个不在当前列表）`}</span>}>
          <label className="input"><IconSearch /><input aria-label="搜索账号" placeholder="搜索账号" value={filters.q} onChange={(e) => setF({ q: e.target.value })} /></label>
          <select aria-label="节点" value={filters.node} onChange={(e) => setF({ node: e.target.value })}>
            <option value="">全部节点</option>
            {nodes.map((n) => <option key={n.id} value={n.id}>{n.name}</option>)}
          </select>
          <select aria-label="种类" value={filters.kind} onChange={(e) => setF({ kind: e.target.value as Filters["kind"] })}>
            <option value="">真人和数字员工</option><option value="human">只看真人</option><option value="ai">只看数字员工</option>
          </select>
          <select aria-label="状态" value={filters.state} onChange={(e) => setF({ state: e.target.value as Filters["state"] })}>
            <option value="">全部状态</option><option value="active">启用中</option><option value="inactive">已停用 / 已归档</option>
          </select>
          <div className="toolbar-row">
            <label className="space-num"><span className="k">配额 ≥</span><input inputMode="numeric" placeholder="—" value={filters.quota} onChange={(e) => setF({ quota: e.target.value.replace(/\D/g, "") })} /><span className="u">%</span></label>
            <label className="space-num"><span className="k">占用 ≥</span><input inputMode="decimal" placeholder="—" value={filters.usedGb} onChange={(e) => setF({ usedGb: e.target.value.replace(/[^\d.]/g, "") })} /><span className="u">GB</span></label>
            <label className="space-num"><span className="k">闲置 ≥</span><input inputMode="numeric" placeholder="—" value={filters.idleDays} onChange={(e) => setF({ idleDays: e.target.value.replace(/\D/g, "") })} /><span className="u">天</span></label>
            <button type="button" className="quiet sm" onClick={() => setFilters(NO_FILTERS)}>清除筛选</button>
          </div>
        </Toolbar>
        <div className="ltable space-pick">
          <table className="mp-t">
            <thead>
              <tr>
                <th className="w-3">
                  <input type="checkbox" aria-label="全选筛出的账号" checked={allShownPicked} disabled={!shown.length}
                    onChange={(e) => setPicked((cur) => { const next = new Set(cur); for (const op of shown) { if (e.target.checked) next.add(op.id); else next.delete(op.id); } return next; })} />
                </th>
                <th>账号</th><th>节点</th><th className="r">占用</th><th className="r">配额</th><th>最近活动</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((op) => (
                <tr key={op.id}>
                  <td><input type="checkbox" aria-label={`选择 ${accountName(op)}`} checked={picked.has(op.id)} onChange={() => togglePick(op.id)} /></td>
                  <td>{accountName(op)}{op.kind === "ai" && <span className="tag">数字员工</span>}{(op.lifecycle || "active") !== "active" && <span className="tag">{op.lifecycle === "archived" ? "已归档" : "已停用"}</span>}</td>
                  <td className="muted">{nodeName(op.home_node_id)}</td>
                  <td className="r num">{op.disk_used_bytes == null ? "-" : bytes(op.disk_used_bytes)}</td>
                  <td className="r num">{op.disk_quota_percent == null ? "不限" : percent(op.disk_quota_percent)}</td>
                  <td className="muted">{op.last_session_at ? new Date(op.last_session_at).toLocaleString("zh-CN", { hour12: false }) : "-"}</td>
                </tr>
              ))}
              {!shown.length && <tr><td colSpan={6}><EmptyState>没有符合条件的账号</EmptyState></td></tr>}
            </tbody>
          </table>
        </div>
      </Section>

      <Section title="2. 清什么">
        <div className="space-items">
          {groupedCatalog(catalog).map(([group, list]) => (
            <div key={group} className="space-item-group">
              <h3>{group}</h3>
              {list.map((item) => (
                <label key={item.key} className="space-item">
                  <input type="checkbox" checked={!!items[item.key]} onChange={() => toggleItem(item)} />
                  <span>{item.label}</span>
                  {item.risk === "medium" && <span className="tag">删了要重新下载 / 生成</span>}
                  {item.days != null && items[item.key] && (
                    <span className="space-num">
                      <input inputMode="numeric" aria-label={`${item.label} 天数`} value={items[item.key].days ?? ""}
                        onChange={(e) => setItems((cur) => ({ ...cur, [item.key]: { days: Math.max(1, Number(e.target.value.replace(/\D/g, "")) || 1) } }))} />
                      天没改过
                    </span>
                  )}
                </label>
              ))}
            </div>
          ))}
        </div>
        <div className="space-actions">
          <button type="button" disabled={busy || !picked.size || !keys.length} onClick={() => void preview()}>{busy && !scan ? "扫描中…" : `预览 ${picked.size} 个账号`}</button>
        </div>
      </Section>

      {scan && (
        <Section
          title="3. 清理预览"
          plain
          actions={
            <button type="button" className="danger" disabled={busy || !targets.length} onClick={() => setConfirm(true)}>
              删除所选文件
            </button>
          }
        >
          <div className="ltable">
            <table className="mp-t">
              <thead>
                <tr><th>账号</th>{keys.map((k) => <th key={k} className="r">{catalog.find((c) => c.key === k)?.label}</th>)}</tr>
              </thead>
              <tbody>
                {scan.map((u) => {
                  const op = byId.get(u.user_id);
                  return (
                    <tr key={u.user_id}>
                      <td>{op ? accountName(op) : u.username || u.user_id}</td>
                      {u.ok ? keys.map((k) => {
                        const cell = u.items?.[k];
                        const on = cells.has(cellKey(u.user_id, k));
                        return (
                          <td key={k} className="r">
                            {cell && cell.count ? (
                              <label className={`space-cell${on ? " on" : ""}`} title={cell.paths.slice(0, 20).join("\n")}>
                                <input type="checkbox" checked={on} onChange={() => setCells((cur) => { const next = new Set(cur); const key = cellKey(u.user_id, k); if (next.has(key)) next.delete(key); else next.add(key); return next; })} />
                                {bytes(cell.bytes)} <span className="muted">· {cell.count} 项</span>
                              </label>
                            ) : <span className="muted">-</span>}
                          </td>
                        );
                      }) : <td colSpan={keys.length} className="err">扫描失败：{u.error}</td>}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Section>
      )}

      <ConfirmDialog
        open={confirm}
        title={`删除 ${targets.length} 个账号的所选文件？`}
        body={`预计释放 ${bytes(total)}。删除后无法恢复。会话记录、恢复和回退所需文件、凭证会保留。已修改或正在使用的文件会跳过。`}
        confirmLabel="删除"
        danger
        busy={busy}
        onConfirm={() => void run()}
        onCancel={() => setConfirm(false)}
      />
    </>
  );
}
