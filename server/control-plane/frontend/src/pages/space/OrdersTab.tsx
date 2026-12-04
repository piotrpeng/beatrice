import { useAdminEvents } from "../../adminEvents";
// 「清理记录」页签：每张清理单的来源、目标、释放、跳过；点一行在右侧抽屉看每个目标（账号或节点
// 数据目录）的结果，执行中的能取消。
import { useCallback, useEffect, useState } from "react";
import { spaceApi, type ControlPlaneNode, type ControlPlaneOperator, type SpaceOrder, type SpaceOrderResult, type SpaceRule, type SpaceTarget } from "../../api";
import { accountName } from "../../components/AccountLabel";
import { bytes } from "../../components/nodeResources";
import { EmptyState, ErrorBar, RelTime, Section, StatusDot, toast } from "../../components/ui";
import { IconRefresh } from "../../icons";
import Drawer from "../models/Drawer";
import "../../styles/settings.css";
import { errorText, ORDER_SOURCE, ORDER_STATUS, orderSummary, SKIP_REASON } from "./shared";

const RECENT_ORDERS_LIMIT = 100;

export default function OrdersTab({
  token,
  operators,
  nodes,
  rules,
  focus,
  onFocus,
}: {
  token: string;
  operators: ControlPlaneOperator[];
  nodes: ControlPlaneNode[];
  rules: SpaceRule[];
  focus: string;
  onFocus: (orderId: string) => void;
}) {
  const [orders, setOrders] = useState<SpaceOrder[] | null>(null);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    try {
      setOrders((await spaceApi.orders(token, RECENT_ORDERS_LIMIT)).orders);
      setError("");
    } catch (e) {
      setError(errorText(e));
    }
  }, [token]);
  useEffect(() => { void load(); }, [load]);
  useAdminEvents(token, (topic) => topic === "space-orders", () => void load());

  const byId = new Map(operators.map((op) => [op.id, op]));
  const nameOf = (id: string, fallback = "") => { const op = byId.get(id); return op ? accountName(op) : fallback || id; };
  const nodeOf = (id: string) => `节点 ${nodes.find((n) => n.id === id)?.name || id} 数据目录`;
  const targetName = (t: SpaceTarget | SpaceOrderResult) =>
    "user_id" in t && t.user_id ? nameOf(t.user_id, "username" in t ? t.username : "") : nodeOf("node_id" in t ? t.node_id : "");
  const ruleName = (id: string | null) => rules.find((r) => r.id === id)?.name || id || "";
  const current = orders?.find((o) => o.id === focus);

  return (
    <>
      {error && <ErrorBar onRetry={() => void load()}>{error}</ErrorBar>}
      <Section title="清理记录" desc={orders?.length === RECENT_ORDERS_LIMIT ? `仅显示最近 ${RECENT_ORDERS_LIMIT} 条` : undefined} plain actions={<button type="button" className="secondary sm" onClick={() => void load()}><IconRefresh />刷新</button>}>
        <div className="ltable">
          <table className="mp-t">
            <thead><tr><th>发起时间</th><th>来源</th><th>目标</th><th>状态</th><th className="r">腾出</th><th className="r">清掉 / 跳过 / 失败</th></tr></thead>
            <tbody>
              {(orders || []).map((order) => {
                const s = orderSummary(order);
                const [label, tone] = ORDER_STATUS[order.status];
                return (
                  <tr key={order.id} className="clickable" onClick={() => onFocus(order.id)}>
                    <td><RelTime value={order.created_at} /></td>
                    <td>{ORDER_SOURCE[order.source]}{order.rule_id && <span className="muted"> · {ruleName(order.rule_id)}</span>}</td>
                    <td>{order.targets.length === 1 ? targetName(order.targets[0]) : `${order.targets.length} 个`}</td>
                    <td><StatusDot tone={tone}>{label}{order.status === "running" && ` ${order.results.length}/${order.targets.length}`}</StatusDot></td>
                    <td className="r num">{bytes(order.freed_bytes)}</td>
                    <td className="r num">{s.cleaned} / {s.skipped} / {s.failed}</td>
                  </tr>
                );
              })}
              {orders && !orders.length && <tr><td colSpan={7}><EmptyState>还没有清理记录</EmptyState></td></tr>}
              {!orders && !error && <tr><td colSpan={7}><EmptyState loading /></td></tr>}
            </tbody>
          </table>
        </div>
      </Section>
      {current && <OrderPanel token={token} order={current} targetName={targetName} onClose={() => onFocus("")} onChanged={load} />}
    </>
  );
}

function OrderPanel({
  token,
  order,
  targetName,
  onClose,
  onChanged,
}: {
  token: string;
  order: SpaceOrder;
  targetName: (r: SpaceOrderResult) => string;
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  const [busy, setBusy] = useState("");
  const [label] = ORDER_STATUS[order.status];
  const act = async (key: string, fn: () => Promise<string>) => {
    setBusy(key);
    try {
      toast(await fn());
      await onChanged();
    } catch (e) {
      toast(errorText(e), { ms: 8000 });
    } finally {
      setBusy("");
    }
  };
  return (
    <Drawer title={`清理单 ${order.id}`} sub={<p className="muted">{`${ORDER_SOURCE[order.source]} · ${label} · 腾出 ${bytes(order.freed_bytes)}`}</p>} onClose={onClose}>
      <div className="space-panel">
        {order.error && <p className="err">{order.error}</p>}
        {order.status === "running" && (
          <p>
            已完成 {order.results.length} / {order.targets.length} 个目标。{" "}
            <button type="button" className="secondary sm" disabled={!!busy || order.cancel_requested}
              onClick={() => void act("cancel", async () => { await spaceApi.cancel(token, order.id); return "已请求取消，当前目标做完后停下"; })}>
              {order.cancel_requested ? "正在取消…" : "取消"}
            </button>
          </p>
        )}
        <p className="muted">发起于 {new Date(order.created_at).toLocaleString("zh-CN", { hour12: false })}{order.client_ip ? ` · ${order.client_ip}` : ""}</p>
        {order.results.map((r) => (
          <div key={r.user_id || `node:${r.node_id}`} className="space-result">
            <h3>{targetName(r)} <span className="muted">· 腾出 {bytes(r.freed_bytes)}</span></h3>
            {r.status === "failed" && <p className="err">失败：{r.error}</p>}
            {r.cleaned.length > 0 && <details><summary>清掉 {r.cleaned.length} 项</summary><ul className="mono">{r.cleaned.map((p) => <li key={p}>{p}</li>)}</ul></details>}
            {r.skipped.length > 0 && <details open><summary>跳过 {r.skipped.length} 项</summary><ul className="mono">{r.skipped.map((s) => <li key={s.path}>{s.path} <span className="muted">· {SKIP_REASON[s.reason] || s.reason}</span></li>)}</ul></details>}
            {r.failed.length > 0 && <details open><summary className="err">删不掉 {r.failed.length} 项</summary><ul className="mono">{r.failed.map((p) => <li key={p}>{p}</li>)}</ul></details>}
          </div>
        ))}
        {!order.results.length && <EmptyState>{order.status === "running" ? "正在处理第一个目标…" : "没有结果"}</EmptyState>}
      </div>
    </Drawer>
  );
}
