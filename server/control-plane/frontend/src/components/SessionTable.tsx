import type { AdminData } from "../api";
import { Link } from "react-router-dom";
import { Copyable, EmptyState, RelTime } from "./ui";
import "../styles/nodes.css";

/**
 * 管理端所有会话列表共用的一张表：节点会话、账号会话、活动会话都按这几列显示。
 *
 * 会话 ID 是引擎自己的原始 ID（Claude Code 的 session id、Codex 的 thread id），
 * 节点库里存在 ``resume_id``；还没跑起来的会话没有。
 */
export type SessionRow = {
  key: string;
  nativeId: string;
  engine: string;
  operator?: string;
  /** 账号名可点：跳到该账号详情页 */
  operatorHref?: string;
  workspace: string;
  status: "running" | "interrupted" | "idle";
  updatedAt: unknown;
};

const STATUS: Record<SessionRow["status"], [string, string]> = {
  running: ["运行中", "ok"], interrupted: ["已中断", "danger"], idle: ["空闲", "neutral"],
};

const ENGINES: Record<string, string> = { claude: "Claude Code", "cc-mgr": "Claude Code", codex: "Codex", oneshot: "记账" };
export function engineName(value: unknown): string { const key = String(value || "").toLowerCase(); return ENGINES[key] || key || "未知"; }

/** 节点 session_list 返回的一行；``live`` 由调用方按快照对账给出。 */
export function fromNodeSession(row: AdminData, operator?: string, live = false, operatorHref?: string): SessionRow {
  const raw = String(row.status || "");
  return {
    key: String(row.id || row.resume_id || ""),
    nativeId: String(row.resume_id || ""),
    engine: String(row.engine || ""),
    operator,
    operatorHref,
    workspace: String(row.workspace_name || row.cwd || ""),
    status: live || raw === "running" ? "running" : raw === "interrupted" ? "interrupted" : "idle",
    updatedAt: row.updated_at,
  };
}

export default function SessionTable({ rows, empty, showOperator = false }: { rows: SessionRow[]; empty: string; showOperator?: boolean }) {
  const headers = [...(showOperator ? ["账号"] : []), "会话 ID", "引擎", "工作区", "状态", "最后更新"];
  return <div className="table-wrap session-tbl"><table><thead><tr>{headers.map((header) => <th key={header}>{header}</th>)}</tr></thead><tbody>
    {rows.map((row, index) => { const [label, tone] = STATUS[row.status]; return <tr key={row.key || index}>
      {showOperator && <td>{row.operator && row.operatorHref ? <Link className="link" to={row.operatorHref}>{row.operator}</Link> : row.operator || "-"}</td>}
      <td className="mono">{row.nativeId ? <Copyable text={row.nativeId} /> : <span className="muted">未建立</span>}</td>
      <td><span className="badge neutral">{engineName(row.engine)}</span></td>
      <td className="muted">{row.workspace || "-"}</td>
      <td><span className={`badge ${tone}`}>{label}</span></td>
      <td className="muted"><RelTime value={row.updatedAt as string | number | null | undefined} /></td>
    </tr>; })}
    {!rows.length && <tr><td colSpan={headers.length}><EmptyState>{empty}</EmptyState></td></tr>}
  </tbody></table></div>;
}
