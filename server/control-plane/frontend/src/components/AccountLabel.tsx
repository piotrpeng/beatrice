// 各页统一的账号显示：数字员工显示员工名 + 所在团队空间，登录名（emp-xxx）只放悬停提示。
import { useEffect, useMemo, useState } from "react";
import { listOperators, type ControlPlaneOperator } from "../api";
import { useAuth } from "../auth";

export function isAiAccount(op: ControlPlaneOperator | null | undefined): boolean {
  return op?.kind === "ai";
}

/** 数字员工用员工名（档案没了退回显示名），真人用登录名。 */
export function accountName(op: ControlPlaneOperator): string {
  if (!isAiAccount(op)) return op.username;
  return op.employee?.name || op.display_name || op.username;
}

/** 数字员工的所在空间；档案随空间删除的写「团队空间已删除」。真人空串。 */
export function accountSpace(op: ControlPlaneOperator): string {
  if (!isAiAccount(op)) return "";
  return op.employee ? op.employee.space_name : "团队空间已删除";
}

/** 纯文本处（下拉、toast）用：员工名 · 空间名；真人就是登录名。 */
export function accountText(op: ControlPlaneOperator): string {
  return isAiAccount(op) ? `${accountName(op)} · ${accountSpace(op)}` : op.username;
}

/** 搜索用：登录名、显示名、员工名、空间名、所有者都能搜到。 */
export function accountSearchText(op: ControlPlaneOperator): string {
  const e = op.employee;
  return [op.username, op.display_name, op.unix_user, e?.name, e?.space_name, e?.owner_name]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

export function AccountLabel({ op, fallback }: { op?: ControlPlaneOperator | null; fallback?: string }) {
  if (!op) return <>{fallback ?? ""}</>;
  if (!isAiAccount(op)) return <span title={op.username}>{op.username}</span>;
  return (
    <span title={op.username}>
      {accountName(op)}
      <span className="muted"> · {accountSpace(op)}</span>
    </span>
  );
}

/** 一次拉全账号，按 id 和登录名都能查；给只拿到 username / user_id 的页面（额度、用量、合规、日志）用。 */
export function useAccountIndex() {
  const { token } = useAuth();
  const [rows, setRows] = useState<ControlPlaneOperator[]>([]);
  useEffect(() => {
    if (!token) return;
    listOperators(token).then(setRows).catch(() => setRows([]));
  }, [token]);
  return useMemo(() => {
    const map = new Map<string, ControlPlaneOperator>();
    for (const op of rows) {
      map.set(op.id, op);
      map.set(op.username, op);
    }
    return { rows, get: (key: string | null | undefined) => (key ? map.get(key) : undefined) };
  }, [rows]);
}
