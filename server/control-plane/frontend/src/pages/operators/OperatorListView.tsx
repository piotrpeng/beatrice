// 账号列表页主体：生命周期漏斗（启用 → 已分配节点 → 近 90 / 30 / 7 天用过，点掉队的那批即筛选）、需要关注、搜索 / 视图 / 筛选工具栏、
// 满宽账号表格（每行写使用状态和原因；多选批量、拖到节点分组上迁移、键盘移动高亮）。
// 「用过」以用量记录为准：近 90 天里最后一天有 Token 的日子。
import { KeyboardEvent, MouseEvent, ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { rpc, type ControlPlaneNode, type ModelGroup } from "../../api";
import { useAuth } from "../../auth";
import { AccountLabel, accountName, accountSearchText, accountSpace } from "../../components/AccountLabel";
import { nodeStatus } from "../../components/NodeSelect";
import { useQuotaReset } from "../../components/QuotaReset";
import { EmptyState, Meter, RelTime, Section, Segmented, StatusDot, Toolbar, usePersistedState } from "../../components/ui";
import { IconSearch } from "../../icons";
import { Funnel } from "../insights/funnel";
import { addDaysISO, daysBetween, todayISO } from "../insights/format";
import {
  isAi,
  lifecycleLabel,
  lifecycleOf,
  lifecycleTone,
  QUOTA_TIGHT_PERCENT,
  sessionCountOf,
  type OperatorRow,
} from "../operatorShared";
import BulkBar from "./BulkBar";
import { dotTone } from "./data";

type View = "node" | "group" | "flat";
type KindFilter = "all" | "human" | "ai";
type StatusFilter = "all" | "active" | "suspended" | "archived";
type Group = { key: string; title: ReactNode; dropNodeId?: string; rows: OperatorRow[] };

/** 使用状态：off=停用/归档，其余按「最后一次有用量」离今天多久分档 */
type Life = "off" | "unassigned" | "never" | "dormant" | "cooling" | "active";
const LIFE_FILTERS = ["enabled", "assigned", "used90", "used30", "active", "unassigned", "never", "dormant", "cooling"] as const;
type LifeFilter = (typeof LIFE_FILTERS)[number] | "";

const UNASSIGNED = "__unassigned";
const NO_GROUP = "__nogroup";

export default function OperatorListView({
  rows,
  nodes,
  groups,
  quotaPct,
  onOpen,
  onReload,
  onError,
  onDropNode,
}: {
  rows: OperatorRow[];
  nodes: ControlPlaneNode[];
  groups: ModelGroup[];
  /** 5 小时额度已用百分比（尽力而为取到的，没有就缺省） */
  quotaPct: Record<string, number>;
  onOpen: (id: string) => void;
  onReload: () => Promise<void>;
  onError: (text: string) => void;
  onDropNode: (operator: OperatorRow, nodeId: string) => void;
}) {
  const { token } = useAuth();
  const reset = useQuotaReset(token, onReload);
  const [view, setView] = usePersistedState<View>("accounts.view", "node");
  const [kind, setKind] = usePersistedState<KindFilter>("accounts.kind", "all");
  const [status, setStatus] = usePersistedState<StatusFilter>("accounts.status", "all");
  const [query, setQuery] = useState("");
  const [lifeFilter, setLifeFilter] = useState<LifeFilter>("");
  // 每个账号近 90 天最后一次有用量的日子；读不到时为空 Map（只按启用 / 分配分档）
  const [lastUse, setLastUse] = useState<Map<string, string> | null>(null);
  useEffect(() => {
    if (!token) return;
    const end = todayISO();
    rpc<{ per_operator?: { operator: string; operator_id?: string; daily?: { day: string; total_tokens: number }[] }[] }>(token, "admin_usage_overview", { days: 90, start_date: addDaysISO(end, -89), end_date: end })
      .then((r) => {
        const m = new Map<string, string>();
        for (const op of r.per_operator || []) {
          const last = [...(op.daily || [])].reverse().find((d) => d.total_tokens > 0)?.day;
          if (!last) continue;
          m.set(op.operator, last);
          if (op.operator_id) m.set(op.operator_id, last);
        }
        setLastUse(m);
      })
      .catch(() => setLastUse(new Map()));
  }, [token]);
  const today = todayISO();
  const idleDays = (row: OperatorRow) => {
    const last = lastUse?.get(row.id) || lastUse?.get(row.username);
    return last ? daysBetween(last, today) - 1 : null;
  };
  const lifeOf = (row: OperatorRow): Life => {
    if (lifecycleOf(row) !== "active") return "off";
    if (!row.home_node_id) return "unassigned";
    const d = idleDays(row);
    return d === null ? "never" : d > 30 ? "dormant" : d > 7 ? "cooling" : "active";
  };
  const matchLife = (row: OperatorRow, f: LifeFilter) => {
    const l = lifeOf(row);
    switch (f) {
      case "": return true;
      case "enabled": return l !== "off";
      case "assigned": return l !== "off" && l !== "unassigned";
      case "used90": return l === "dormant" || l === "cooling" || l === "active";
      case "used30": return l === "cooling" || l === "active";
      default: return l === f;
    }
  };
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [cursor, setCursor] = useState("");
  const [dragId, setDragId] = useState("");
  const [overKey, setOverKey] = useState("");
  const anchor = useRef("");
  const searchRef = useRef<HTMLInputElement>(null);
  const tableRef = useRef<HTMLDivElement>(null);

  // 「/」聚焦搜索
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable)) return;
      e.preventDefault();
      searchRef.current?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // 刷新后丢掉已不存在的选择
  useEffect(() => {
    setPicked((cur) => {
      const next = new Set([...cur].filter((id) => rows.some((row) => row.id === id)));
      return next.size === cur.size ? cur : next;
    });
  }, [rows]);

  const nodeName = (row: OperatorRow) =>
    row.home_node_name || nodes.find((item) => item.id === row.home_node_id)?.name || row.home_node_id || "";

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rows.filter((row) => {
      if (kind !== "all" && (kind === "ai") !== isAi(row)) return false;
      if (status !== "all" && lifecycleOf(row) !== status) return false;
      if (lifeFilter && !matchLife(row, lifeFilter)) return false;
      return !q || accountSearchText(row).includes(q);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, kind, status, query, lifeFilter, lastUse]);

  const sections: Group[] = useMemo(() => {
    if (view === "flat") return [{ key: "all", title: null, rows: shown }];
    if (view === "group") {
      const out: Group[] = groups.map((group) => ({ key: group.id, title: group.name, rows: shown.filter((row) => row.model_group_id === group.id) }));
      const known = new Set(groups.map((group) => group.id));
      out.push({ key: NO_GROUP, title: "未挂组", rows: shown.filter((row) => !row.model_group_id || !known.has(row.model_group_id)) });
      return out.filter((section) => section.rows.length);
    }
    const out: Group[] = [];
    const lost = shown.filter((row) => !row.home_node_id);
    if (lost.length) out.push({ key: UNASSIGNED, title: <StatusDot tone="bad">未分配节点</StatusDot>, rows: lost });
    for (const node of nodes) {
      out.push({
        key: node.id,
        title: <StatusDot tone={dotTone(nodeStatus(node).tone)}>{node.name}</StatusDot>,
        dropNodeId: node.id,
        rows: shown.filter((row) => row.home_node_id === node.id),
      });
    }
    // 归属的节点已不在节点列表里
    const known = new Set(nodes.map((node) => node.id));
    for (const row of shown) {
      if (row.home_node_id && !known.has(row.home_node_id) && !out.some((s) => s.key === row.home_node_id)) {
        out.push({ key: row.home_node_id, title: <StatusDot tone="off">{nodeName(row)}</StatusDot>, rows: shown.filter((r) => r.home_node_id === row.home_node_id) });
      }
    }
    return out;
  }, [view, shown, groups, nodes]);

  const order = sections.filter((s) => !collapsed.has(s.key)).flatMap((s) => s.rows);
  const pickedRows = rows.filter((row) => picked.has(row.id));
  const dragging = rows.find((row) => row.id === dragId) || null;
  const showNodeCol = view !== "node";
  const showGroupCol = view !== "group";
  const colCount = 6 + (showNodeCol ? 1 : 0) + (showGroupCol ? 1 : 0);

  const toggle = (id: string) =>
    setPicked((cur) => {
      const next = new Set(cur);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const click = (e: MouseEvent, row: OperatorRow) => {
    setCursor(row.id);
    if (e.shiftKey && anchor.current) {
      const a = order.findIndex((r) => r.id === anchor.current);
      const b = order.findIndex((r) => r.id === row.id);
      if (a >= 0 && b >= 0) {
        setPicked(new Set(order.slice(Math.min(a, b), Math.max(a, b) + 1).map((r) => r.id)));
        return;
      }
    }
    anchor.current = row.id;
    if (e.ctrlKey || e.metaKey) toggle(row.id);
    else onOpen(row.id);
  };

  const onTableKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" && picked.size) return setPicked(new Set());
    if (e.key === "Enter" && cursor && order.some((r) => r.id === cursor)) return onOpen(cursor);
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    if (!order.length) return;
    e.preventDefault();
    const at = order.findIndex((r) => r.id === cursor);
    const next = order[Math.max(0, Math.min(order.length - 1, at < 0 ? 0 : at + (e.key === "ArrowDown" ? 1 : -1)))];
    setCursor(next.id);
    tableRef.current?.querySelector(`[data-id="${CSS.escape(next.id)}"]`)?.scrollIntoView({ block: "nearest" });
  };

  const sub = (row: OperatorRow): ReactNode => {
    if (!isAi(row)) return row.username;
    const e = row.employee;
    return (
      <>
        {accountSpace(row)}
        {e && <> · 所有者 {e.owner_name}</>}
        {e && !e.owner_ok && <> <span className="tag acc-warn">所有者不可用</span></>}
      </>
    );
  };

  const nodeCell = (row: OperatorRow) => {
    if (!row.home_node_id) return <StatusDot tone="bad">未分配节点</StatusDot>;
    const node = nodes.find((n) => n.id === row.home_node_id);
    return <StatusDot tone={node ? dotTone(nodeStatus(node).tone) : "off"}>{nodeName(row)}</StatusDot>;
  };

  const canDrop = (s: Group) => !!(dragging && s.dropNodeId && dragging.home_node_id !== s.dropNodeId);
  const toggleCollapse = (key: string) => setCollapsed((cur) => { const n = new Set(cur); if (!n.delete(key)) n.add(key); return n; });

  const unassigned = rows.filter((row) => !row.home_node_id);
  const tight = rows.filter((row) => (quotaPct[row.id] ?? 0) >= QUOTA_TIGHT_PERCENT);
  const todo = [
    { title: "未分配节点", rows: unassigned, note: () => "", reset: false },
    { title: "5 小时额度紧张", rows: tight, note: (row: OperatorRow) => `${quotaPct[row.id]}%`, reset: true },
  ].filter((group) => group.rows.length);

  const lifeBadge = (row: OperatorRow) => {
    const l = lifeOf(row);
    const life = lifecycleOf(row);
    if (l === "off") return <span className={`badge ${{ ok: "ok", warn: "warn", bad: "danger", off: "neutral", info: "info" }[lifecycleTone(life)]}`}>{lifecycleLabel(life)}</span>;
    if (l === "unassigned") return <span className="badge danger">未分配节点</span>;
    if (!lastUse) return <span className="faint">…</span>;
    const d = idleDays(row);
    if (l === "never") {
      const age = row.created_at ? daysBetween(row.created_at.slice(0, 10), today) - 1 : null;
      return <span className="badge neutral" title="近 90 天没有任何用量记录">{age !== null && age <= 90 ? `建号 ${age} 天，还没用过` : "90 天没用过"}</span>;
    }
    if (l === "dormant") return <span className="badge warn">沉睡 · {d} 天没用</span>;
    if (l === "cooling") return <span className="badge neutral">降温 · {d} 天没用</span>;
    return <span className="badge ok">活跃 · {d === 0 ? "今天在用" : `${d} 天前`}</span>;
  };

  const lives = rows.map(lifeOf);
  const cnt = (...ls: Life[]) => lives.filter((l) => ls.includes(l)).length;
  const offCount = cnt("off");

  const renderRow = (row: OperatorRow) => {
    const life = lifecycleOf(row);
    const running = sessionCountOf(row);
    const pct = quotaPct[row.id];
    const checked = picked.has(row.id);
    return (
      <tr
        key={row.id}
        data-id={row.id}
        className={`clickable${row.id === cursor ? " on" : ""}${checked ? " picked" : ""}${life !== "active" ? " dim" : ""}${row.id === dragId ? " dragging" : ""}`}
        draggable={view === "node"}
        onDragStart={(e) => { e.dataTransfer.setData("text/plain", row.id); e.dataTransfer.effectAllowed = "move"; setDragId(row.id); }}
        onDragEnd={() => { setDragId(""); setOverKey(""); }}
        onClick={(e) => click(e, row)}
      >
        <td className="ck-col" onClick={(e) => { e.stopPropagation(); anchor.current = row.id; setCursor(row.id); toggle(row.id); }}>
          <span className={`ck${checked ? " on" : ""}${picked.size ? " any" : ""}`} role="checkbox" aria-checked={checked} aria-label={`选择 ${accountName(row)}`} />
        </td>
        <td>
          <div className="cell-main">
            <span className={`ava${isAi(row) ? " ai" : ""}`}>{accountName(row).slice(0, 1).toUpperCase()}</span>
            <div className="acc-cell-id">
              <div className="acc-cell-name">
                <b className="cell-trunc" title={row.username}>{accountName(row)}</b>
                {isAi(row) && <span className="tag info">数字员工</span>}
                {life !== "active" && <span className="tag">{lifecycleLabel(life)}</span>}
                {isAi(row) && !row.employee && <span className="tag">空间已删</span>}
              </div>
              <div className="cell-sub">{sub(row)}</div>
            </div>
          </div>
        </td>
        {showNodeCol && <td>{nodeCell(row)}</td>}
        {showGroupCol && <td>{row.model_group_name || <span className="tag" title="没挂模型分组，按默认分组算">默认分组</span>}</td>}
        <td>{pct !== undefined ? <Meter value={pct} fill warnAt={79} badAt={99} /> : <span className="faint" title="不限额，或归属节点读不到">—</span>}</td>
        <td className="r num">{running ? <span className="badge info">{running}</span> : <span className="faint">0</span>}</td>
        <td>{isAi(row) ? <span className="faint">不登录</span> : <RelTime value={row.last_login_at} empty="从未登录" />}</td>
        <td>{lifeBadge(row)}</td>
      </tr>
    );
  };

  return (
    <>
      <Section
        title="账号用起来了吗"
        desc={lastUse ? undefined : "正在读取近 90 天用量…"}
        actions={lifeFilter ? <button type="button" className="quiet sm" onClick={() => setLifeFilter("")}>清除筛选</button> : undefined}
      >
        <Funnel
          active={lifeFilter}
          onPick={(k) => setLifeFilter((cur) => (cur === k ? "" : (k as LifeFilter)))}
          steps={[
            { key: "enabled", label: "启用的账号", value: rows.length - offCount, hint: offCount ? `另有 ${offCount} 个停用或归档` : undefined },
            { key: "assigned", label: "已分配节点", value: rows.length - offCount - cnt("unassigned") },
            { key: "used90", label: "近 90 天用过", value: cnt("dormant", "cooling", "active") },
            { key: "used30", label: "近 30 天用过", value: cnt("cooling", "active") },
            { key: "active", label: "近 7 天在用", value: cnt("active"), hint: `其中数字员工 ${rows.filter((r) => isAi(r) && lifeOf(r) === "active").length} 个` },
          ]}
          drops={[
            { key: "unassigned", label: "没分到节点", value: cnt("unassigned") },
            { key: "never", label: "分了但没用过", value: cnt("never") },
            { key: "dormant", label: "沉睡超过 30 天", value: cnt("dormant") },
            { key: "cooling", label: "这周没用", value: cnt("cooling") },
            null,
          ]}
        />
      </Section>

      {todo.length > 0 && (
        <Section title="需要关注">
          {todo.map((group) => (
            <div className="acc-todo-group" key={group.title}>
              <h3 className="sub-title">{group.title} · {group.rows.length}</h3>
              <div className="acc-todo">
                {group.rows.slice(0, 8).map((row) => (
                  <span key={row.id} className="acc-todo-item">
                    <button type="button" className="secondary sm" onClick={() => onOpen(row.id)}>
                      <AccountLabel op={row} />{group.note(row) && <span className="muted"> {group.note(row)}</span>}
                    </button>
                    {group.reset && (
                      <button type="button" className="quiet sm" disabled={reset.busy} onClick={() => reset.ask([{ user_id: row.id, label: accountName(row) }])}>重置用量</button>
                    )}
                  </span>
                ))}
                {group.rows.length > 8 && <span className="muted">还有 {group.rows.length - 8} 个</span>}
              </div>
            </div>
          ))}
        </Section>
      )}
      {reset.dialog}

      <div className="acc-listing">
        <Toolbar end={<span className="toolbar-count">{shown.length === rows.length ? `共 ${rows.length} 个` : `筛出 ${shown.length} / ${rows.length}`}</span>}>
          <label className="input">
            <IconSearch />
            <input
              ref={searchRef}
              aria-label="搜索账号"
              placeholder="搜索账号、员工、空间或 Unix 身份"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Escape") { setQuery(""); searchRef.current?.blur(); } }}
            />
          </label>
          <Segmented<View>
            value={view}
            onChange={setView}
            options={[{ value: "node", label: "按节点" }, { value: "group", label: "按分组" }, { value: "flat", label: "平铺" }]}
          />
          <select aria-label="账号类型" className={`acc-fsel${kind !== "all" ? " on" : ""}`} value={kind} onChange={(e) => setKind(e.target.value as KindFilter)}>
            <option value="all">全部类型</option>
            <option value="human">真人</option>
            <option value="ai">数字员工</option>
          </select>
          <select aria-label="账号状态" className={`acc-fsel${status !== "all" ? " on" : ""}`} value={status} onChange={(e) => setStatus(e.target.value as StatusFilter)}>
            <option value="all">全部状态</option>
            <option value="active">启用</option>
            <option value="suspended">已停用</option>
            <option value="archived">已归档</option>
          </select>
        </Toolbar>
        {view === "node" && <p className="acc-hint">拖动账号可调整归属节点。</p>}

        {sections.length ? (
          <div className="ltable" ref={tableRef} tabIndex={0} onKeyDown={onTableKey} aria-label="账号列表">
            <table>
              <thead>
                <tr>
                  <th className="ck-col" />
                  <th>账号</th>
                  {showNodeCol && <th>节点</th>}
                  {showGroupCol && <th>模型分组</th>}
                  <th>5 小时额度</th>
                  <th className="r">运行中会话</th>
                  <th>最近登录</th>
                  <th>使用状态</th>
                </tr>
              </thead>
              <tbody>
                {sections.map((section) => {
                  const closed = collapsed.has(section.key);
                  const droppable = canDrop(section);
                  return [
                    section.title !== null && (
                      <tr
                        key={`g:${section.key}`}
                        className={`group-row clickable${droppable ? " can-drop" : ""}${overKey === section.key ? " over" : ""}`}
                        onClick={() => toggleCollapse(section.key)}
                        onDragOver={(e) => {
                          if (!droppable) return;
                          e.preventDefault();
                          setOverKey(section.key);
                        }}
                        onDragLeave={() => setOverKey((cur) => (cur === section.key ? "" : cur))}
                        onDrop={(e) => {
                          if (!droppable || !dragging || !section.dropNodeId) return;
                          e.preventDefault();
                          setOverKey("");
                          setDragId("");
                          onDropNode(dragging, section.dropNodeId);
                        }}
                      >
                        <td colSpan={colCount}>
                          <span className={`acc-caret${closed ? " closed" : ""}`} aria-hidden>▾</span>
                          {section.title}
                          <span className="n">{section.rows.length}</span>
                          {droppable && <span className="acc-drop-tip">松手即迁入这个节点</span>}
                        </td>
                      </tr>
                    ),
                    ...(closed ? [] : section.rows.map(renderRow)),
                  ];
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState>{rows.length ? "没有符合筛选条件的账号。" : "暂无账号。"}</EmptyState>
        )}

        {pickedRows.length > 0 && (
          <BulkBar token={token!} picked={pickedRows} nodes={nodes} groups={groups} onClear={() => setPicked(new Set())} onDone={onReload} onError={onError} />
        )}
      </div>
    </>
  );
}
