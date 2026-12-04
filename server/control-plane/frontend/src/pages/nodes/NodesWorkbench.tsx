import { useAdminEvents } from "../../adminEvents";
import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { getNodeRuntimeSnapshot, listNodes } from "../../api";
import { useAuth } from "../../auth";
import { BackLink, DetailPage, EmptyState, ErrorBar, PageBody, PageHeader, toast } from "../../components/ui";
import { IconPause, IconPlay, IconPlus, IconRefresh } from "../../icons";
import "../../styles/nodes.css";
import NodeDetail, { parseTab, type Tab } from "./NodeDetail";
import NodeOverview from "./NodeOverview";
import NodeDeployment, { type DeploymentTarget } from "./NodeDeployment";
import { message, useEngineVersions, type NodeRow } from "./shared";

// C5（冻结决策）：自动刷新只读 CP 已接收的心跳快照（≤30 秒陈旧 + stale 标识），
// 不产生任何节点 probe；首帧与手动「立即采集」才直打节点完整 probe。
const POLL_MS = 60000;

/** /nodes（列表页）与 /nodes/:nodeId（详情页）共用：同一份加载与轮询状态，按有没有 :nodeId 渲染两种视图。 */
export default function NodesWorkbench() {
  const { token } = useAuth();
  const navigate = useNavigate();
  const { nodeId = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const tab = parseTab(params.get("tab"));
  const { latest, versions, checking, reload: reloadVersions } = useEngineVersions(token);

  const [rows, setRows] = useState<NodeRow[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [paused, setPaused] = useState(false);
  const [updated, setUpdated] = useState<Date | null>(null);
  const [collecting, setCollecting] = useState(false);
  const [deploymentTarget, setDeploymentTarget] = useState<DeploymentTarget | null>(null);
  const inFlight = useRef(false);

  const snapshotOf = useCallback(async (id: string, refresh: boolean): Promise<Pick<NodeRow, "snapshot" | "error">> => {
    try { return { snapshot: await getNodeRuntimeSnapshot(token!, id, refresh || undefined), error: "" }; } catch (reason) { return { snapshot: {}, error: message(reason) }; }
  }, [token]);

  const load = useCallback(async (refresh = false) => {
    if (!token || inFlight.current) return;
    inFlight.current = true; setLoading(true);
    try {
      const nodes = await listNodes(token);
      const values = await Promise.all(nodes.map(async (node): Promise<NodeRow> => ({ node, ...(await snapshotOf(node.id, refresh)) })));
      setRows(values);
      setError(""); setUpdated(new Date()); setLoaded(true);
    } catch (reason) { setError(message(reason)); } finally { setLoading(false); inFlight.current = false; }
  }, [token, snapshotOf]);

  // 进页只读心跳快照：直打 probe 要等最慢那台，离线节点会把整张列表拖到超时。
  useEffect(() => {
    void load();
    if (paused) return;
    const id = window.setInterval(() => { if (!document.hidden) void load(); }, POLL_MS);
    return () => window.clearInterval(id);
  }, [load, paused]);
  useAdminEvents(token, (topic) => topic === "nodes", () => { if (!paused) void load(); });
  // 回到前台时补读资源采样。
  useEffect(() => {
    if (paused) return;
    const onVisible = () => { if (document.visibilityState === "visible") void load(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [load, paused]);

  /** 只对选中的这台直打 probe，不动其它节点。 */
  const collectOne = useCallback(async (id: string) => {
    setCollecting(true);
    try {
      const next = await snapshotOf(id, true);
      setRows((current) => current.map((row) => (row.node.id === id ? { ...row, ...next } : row)));
      setUpdated(new Date());
    } finally { setCollecting(false); }
  }, [snapshotOf]);
  const collectAll = () => { void load(true); void reloadVersions(true); };

  // 选中节点时只采这一台，避免点一下就让所有节点各被 probe 一遍。
  const selected = rows.find((row) => row.node.id === nodeId);
  const selectedKnown = useRef("");
  useEffect(() => {
    if (!selected || selectedKnown.current === selected.node.id) return;
    selectedKnown.current = selected.node.id;
    void collectOne(selected.node.id);
  }, [selected, collectOne]);
  useEffect(() => { if (!nodeId) selectedKnown.current = ""; }, [nodeId]);

  const select = (id: string) => navigate(`/nodes/${encodeURIComponent(id)}${params.get("tab") ? `?tab=${tab}` : ""}`);
  const setTab = (next: Tab) => setParams((current) => { const copy = new URLSearchParams(current); copy.set("tab", next); return copy; }, { replace: true });

  const missing = !!nodeId && loaded && !selected;
  const refreshState = <>
    <span className="resource-update-state">{paused ? "已暂停" : loading ? "更新中" : "自动更新"}{updated ? ` · ${updated.toLocaleTimeString("zh-CN", { hour12: false })}` : ""}</span>
    <button type="button" className="icon-btn" title={paused ? "继续自动更新" : "暂停自动更新"} aria-label={paused ? "继续自动更新" : "暂停自动更新"} onClick={() => setPaused((value) => !value)}>{paused ? <IconPlay /> : <IconPause />}</button>
    <button type="button" className="icon-btn" title="立即采集全部节点" aria-label="立即采集全部节点" disabled={loading} onClick={collectAll}><IconRefresh /></button>
  </>;
  const errorBar = error && <ErrorBar onRetry={collectAll}>资源更新失败：{error}</ErrorBar>;
  return <>
    {nodeId ? <DetailPage>
      <div className="nw-backrow">
        <BackLink to="/nodes">节点</BackLink>
        <div className="nw-backrow-acts">{refreshState}</div>
      </div>
      {errorBar}
      {selected ? <NodeDetail
        key={selected.node.id} row={selected} latest={latest} versions={versions} collecting={collecting} tab={tab} onTab={setTab}
        onDeploy={mode => setDeploymentTarget({mode, nodeId: selected.node.id, name: selected.node.name})}
        onCollect={() => collectOne(selected.node.id)} onReload={() => load()} onDeleted={() => { toast("节点已删除"); navigate("/nodes"); void load(true); }}
      /> : <EmptyState loading={!missing}>没有找到这个节点，可能已被删除。</EmptyState>}
    </DetailPage> : <>
      <PageHeader title="节点" count={loaded ? rows.length : undefined} actions={<>
        {refreshState}
        <button type="button" onClick={() => setDeploymentTarget({mode: "install"})}><IconPlus />添加节点</button>
      </>} />
      <PageBody>
        {errorBar}
        <NodeOverview rows={rows} latest={latest} versions={versions} loading={loading && !loaded}
          onSelect={select} onCreate={() => setDeploymentTarget({mode: "install"})} />
      </PageBody>
    </>}
    {token && <NodeDeployment token={token} target={deploymentTarget} list={!nodeId} onClose={() => setDeploymentTarget(null)} onChange={() => void load()} />}
  </>;
}
