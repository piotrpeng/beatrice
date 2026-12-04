import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listNodeSessions, type AdminData } from "../../api";
import { useAuth } from "../../auth";
import { accountText, useAccountIndex } from "../../components/AccountLabel";
import SessionTable, { fromNodeSession } from "../../components/SessionTable";
import { number, obj, operatorSessionKeys, pick, type UserResource } from "../../components/nodeResources";
import { ErrorBar, Switch, usePersistedState } from "../../components/ui";
import { message } from "./shared";

const PAGE_SIZE = 50;
const rowsOf = (root: AdminData, path: string): AdminData[] => { const value = pick(root, path); return Array.isArray(value) ? value.map(obj) : []; };

/** 节点上的会话：账号用户名 + 引擎原始会话 ID（不显示内部 id），可只看运行中，分页。 */
export default function SessionsTab({ nodeId, operators, users, reloadKey }: { nodeId: string; operators: AdminData[]; users: UserResource[]; reloadKey: number }) {
  const { token } = useAuth();
  const [data, setData] = useState<AdminData>({});
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [offset, setOffset] = useState(0);
  const [liveOnly, setLiveOnly] = usePersistedState("node-sessions:live-only", false);
  // 翻页只经 ref 传 offset，避免 load 因 offset 变化换引用而重复触发 effect。
  const offsetRef = useRef(0);
  const load = useCallback(async (at = offsetRef.current) => {
    if (!token) return;
    setLoading(true);
    try { setData(await listNodeSessions(token, nodeId, PAGE_SIZE, at)); setError(""); } catch (reason) { setError(`会话列表不可用：${message(reason)}`); } finally { setLoading(false); }
  }, [token, nodeId]);
  useEffect(() => { offsetRef.current = 0; setOffset(0); void load(0); }, [load, reloadKey]);
  const go = (next: number) => { offsetRef.current = next; setOffset(next); void load(next); };

  const sessions = useMemo(() => rowsOf(data, "sessions"), [data]);
  const total = number(pick(data, "total")) ?? sessions.length;
  // 「运行中」两边的键按引擎不同（Claude 落在会话行 title，Codex 落在 resume_id）。
  const liveKeys = useMemo(() => operatorSessionKeys(operators), [operators]);
  const isLive = useCallback((session: AdminData) => {
    const engine = String(session.engine || "claude");
    const key = String(engine === "codex" ? session.resume_id || "" : session.title || "");
    return key !== "" && liveKeys.get(engine)?.has(key) === true;
  }, [liveKeys]);
  // 会话行的 operator 是库里的 operator_id（op_…），那是实现细节；快照里有同一个账号的 display_name，翻成它再看。
  const names = useMemo(() => {
    const map = new Map<string, string>();
    for (const user of users) map.set(user.id, user.name);
    for (const op of operators) {
      const display = pick(op, "display_name");
      if (!display) continue;
      for (const key of [pick(op, "operator_id"), pick(op, "local_id"), pick(op, "name")]) if (key) map.set(String(key), String(display));
    }
    return map;
  }, [users, operators]);
  const accounts = useAccountIndex();
  const label = (session: AdminData) => { const op = accounts.get(String(session.operator || "")) ?? accounts.get(String(session.operator_name || "")); return op ? accountText(op) : plainLabel(session); };
  const plainLabel = (session: AdminData) => String(session.operator_name || names.get(String(session.operator || "")) || session.operator || "-");
  const visible = liveOnly ? sessions.filter(isLive) : sessions;
  const page = Math.floor(offset / PAGE_SIZE) + 1;

  return <div className="nw-tab">
    {error && <ErrorBar onRetry={() => void load()}>{error}</ErrorBar>}
    <div className="nw-bar">
      <label className="nw-switch"><Switch checked={liveOnly} onChange={setLiveOnly} label="只看运行中" />只看运行中</label>
      <span className="nw-sub">共 {total} 条{liveOnly ? `，本页 ${visible.length} 条在运行` : ""}</span>
      <span className="sp" />
      <button type="button" className="secondary sm" disabled={loading} onClick={() => void load()}>{loading ? "加载中…" : "刷新"}</button>
    </div>
    <SessionTable showOperator rows={visible.map((session) => fromNodeSession(session, label(session), isLive(session), session.operator ? `/operators/${encodeURIComponent(String(session.operator))}` : undefined))} empty={liveOnly ? "当前没有正在运行的会话" : loading ? "加载中…" : "该节点还没有真实会话"} />
    <div className="pager">
      <span>第 {page} / {Math.max(1, Math.ceil(total / PAGE_SIZE))} 页</span>
      <span className="sp" />
      <button type="button" className="secondary sm" disabled={loading || offset <= 0} onClick={() => go(Math.max(0, offset - PAGE_SIZE))}>上一页</button>
      <button type="button" className="secondary sm" disabled={loading || offset + PAGE_SIZE >= total} onClick={() => go(offset + PAGE_SIZE)}>下一页</button>
    </div>
  </div>;
}
