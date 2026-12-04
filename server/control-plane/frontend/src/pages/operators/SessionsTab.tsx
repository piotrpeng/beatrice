import { useCallback, useEffect, useState } from "react";
import { listOperatorNodeSessions, type AdminData } from "../../api";
import SessionTable, { fromNodeSession } from "../../components/SessionTable";
import { IconRefresh } from "../../icons";
import { Section, Switch } from "../../components/ui";
import { message } from "../operatorShared";
import { pick, rowsOf } from "./data";
import type { DetailCtx } from "./types";

const PAGE = 50;

export default function SessionsTab({ ctx }: { ctx: DetailCtx }) {
  const { token, operator } = ctx;
  const [data, setData] = useState<AdminData>({});
  const [offset, setOffset] = useState(0);
  const [all, setAll] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await listOperatorNodeSessions(token, operator.id, { limit: PAGE, offset, includePlaceholders: all }));
      setError("");
    } catch (e) {
      setError(`会话读取失败：${message(e)}`);
    } finally {
      setLoading(false);
    }
  }, [token, operator.id, offset, all, ctx.rev]);
  useEffect(() => void load(), [load]);

  const rows = rowsOf(data, "sessions");
  const total = Number(pick(data, "total")) || rows.length;
  return (
    <div className="acc-pane">
      <Section
        title="会话"
        plain
        actions={
          <>
            <label className="checkbox-inline">显示占位记录<Switch label="显示占位记录" checked={all} onChange={(v) => { setOffset(0); setAll(v); }} /></label>
            <button type="button" className="secondary sm" disabled={loading} onClick={() => void load()}><IconRefresh />刷新</button>
          </>
        }
      >
        {error && <p className="resource-warning">{error}</p>}
        <SessionTable rows={rows.map((s) => fromNodeSession(s, operator.username))} empty={all ? "节点未返回会话" : "这个账号还没有跑过的会话"} />
        <div className="acc-pager">
          <span className="toolbar-count">共 {total} 条{total > PAGE && ` · 第 ${Math.floor(offset / PAGE) + 1} 页`}</span>
          <button type="button" className="secondary sm" disabled={loading || offset <= 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>上一页</button>
          <button type="button" className="secondary sm" disabled={loading || offset + PAGE >= total} onClick={() => setOffset(offset + PAGE)}>下一页</button>
        </div>
      </Section>
    </div>
  );
}
