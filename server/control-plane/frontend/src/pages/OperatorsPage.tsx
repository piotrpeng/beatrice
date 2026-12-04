import { useAdminEvents } from "../adminEvents";
// 账号：/operators 是列表页（关键数字 + 满宽账号表格），/operators/:name 是账号详情页。两者共用同一份数据加载与事件刷新。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { listModelGroups, listNodes, listOperators, listTokenQuotas, type ControlPlaneNode, type ModelGroup } from "../api";
import { useAuth } from "../auth";
import PasswordModal from "../components/PasswordModal";
import { BackLink, DetailPage, EmptyState, ErrorBar, PageBody, PageHeader } from "../components/ui";
import { IconPlus, IconRefresh } from "../icons";
import "../styles/accounts.css";
import { message, operatorPath, type OperatorRow } from "./operatorShared";
import CreateOperatorModal from "./operators/CreateOperatorModal";
import NodeChangeDialog from "./operators/NodeChangeDialog";
import OperatorDetail from "./operators/OperatorDetail";
import OperatorListView from "./operators/OperatorListView";
import { parseTab } from "./operators/types";


export default function OperatorsPage() {
  const { token } = useAuth();
  const navigate = useNavigate();
  const { name: selectedId = "" } = useParams();
  const [params] = useSearchParams();
  const tab = parseTab(params.get("tab"));

  const [rows, setRows] = useState<OperatorRow[]>([]);
  const [nodes, setNodes] = useState<ControlPlaneNode[]>([]);
  const [groups, setGroups] = useState<ModelGroup[]>([]);
  const [quotaPct, setQuotaPct] = useState<Record<string, number>>({});
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [rev, setRev] = useState(0);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<{ username: string; password: string } | null>(null);
  const [nodeChange, setNodeChange] = useState<{ operator: OperatorRow; targetId: string } | null>(null);
  const seq = useRef(0);

  const loadOperators = useCallback(async () => {
    if (!token) return;
    const mine = ++seq.current;
    setBusy(true);
    try {
      const ops = await listOperators(token);
      if (mine !== seq.current) return;
      setRows(ops as OperatorRow[]);
      setError("");
    } catch (e) {
      if (mine === seq.current) setError(message(e));
    } finally {
      if (mine === seq.current) {
        setLoaded(true);
        setBusy(false);
      }
    }
  }, [token]);
  const loadNodes = useCallback(async () => {
    if (token) await listNodes(token).then(setNodes, () => {});
  }, [token]);
  const loadGroups = useCallback(async () => {
    if (token) await listModelGroups(token).then((result) => setGroups(result.groups || []), () => {});
  }, [token]);
  const quotaSeq = useRef(0);
  const loadQuotas = useCallback(async () => {
    if (!token) return;
    const mine = ++quotaSeq.current;
    // 额度跨节点聚合，独立加载。
    await listTokenQuotas(token).then((result) => {
      if (mine !== quotaSeq.current) return;
      const next: Record<string, number> = {};
      for (const row of result.operators || []) {
        if (typeof row.token_quota_used_percent === "number") next[row.user_id] = row.token_quota_used_percent;
      }
      setQuotaPct(next);
    }, () => {});
  }, [token]);
  const load = useCallback(async () => {
    void loadQuotas();
    await Promise.all([loadOperators(), loadNodes(), loadGroups()]);
  }, [loadOperators, loadNodes, loadGroups, loadQuotas]);

  useEffect(() => void load(), [load]);
  useAdminEvents(token, (topic) => topic === "operators", () => void loadOperators());
  useAdminEvents(token, (topic) => topic === "nodes", () => void loadNodes());
  useAdminEvents(token, (topic) => topic === "model-groups", () => void loadGroups());
  useAdminEvents(token, (topic) => topic === "quota" || topic === "operators", () => void loadQuotas());

  const selected = useMemo(() => rows.find((row) => row.id === selectedId), [rows, selectedId]);
  const onTab = (next: string) => navigate(operatorPath(selectedId, next === "overview" ? undefined : next), { replace: true });
  const retry = (
    <ErrorBar onRetry={() => void load()}>
      <span className="acc-err-lines">{error}</span>
    </ErrorBar>
  );

  return (
    <>
      {selectedId ? (
        <DetailPage>
          <BackLink to="/operators">账号</BackLink>
          {selected && token ? (
            <OperatorDetail
              key={selected.id}
              token={token}
              operator={selected}
              nodes={nodes}
              groups={groups}
              tab={tab}
              rev={rev}
              onTab={onTab}
              onChanged={() => void load()}
              onDeleted={() => { navigate("/operators", { replace: true }); void load(); }}
            />
          ) : !loaded ? (
            <EmptyState loading />
          ) : error ? (
            retry
          ) : (
            <EmptyState>未找到账号（user_id: {selectedId}）。可能已被删除，或链接不对。</EmptyState>
          )}
        </DetailPage>
      ) : (
        <>
          <PageHeader
            title="账号"
            count={loaded ? rows.length : undefined}
            busy={busy && loaded}
            actions={
              <>
                <button type="button" className="secondary" disabled={busy} onClick={() => { void load(); setRev((n) => n + 1); }}>
                  <IconRefresh />刷新
                </button>
                <button type="button" onClick={() => setCreating(true)}><IconPlus />新建账号</button>
              </>
            }
          />
          <PageBody>
            {error && retry}
            {!loaded ? (
              <EmptyState loading />
            ) : (
              <OperatorListView
                rows={rows}
                nodes={nodes}
                groups={groups}
                quotaPct={quotaPct}
                onOpen={(id) => navigate(operatorPath(id))}
                onReload={load}
                onError={setError}
                onDropNode={(operator, targetId) => setNodeChange({ operator, targetId })}
              />
            )}
          </PageBody>
        </>
      )}

      {creating && token && (
        <CreateOperatorModal
          token={token}
          nodes={nodes}
          onClose={() => setCreating(false)}
          onCreated={(result) => {
            setCreating(false);
            void load();
            if (result.id) navigate(operatorPath(result.id));
            if (result.password) setCreated({ username: result.username, password: result.password });
            else setError("账号已创建，但服务端未返回一次性初始密码。请进入账号详情重置密码后再交付账号。");
          }}
        />
      )}
      {nodeChange && token && (
        <NodeChangeDialog
          token={token}
          operator={nodeChange.operator}
          nodes={nodes}
          targetId={nodeChange.targetId}
          onClose={() => setNodeChange(null)}
          onDone={({ started }) => {
            const id = nodeChange.operator.id;
            setNodeChange(null);
            setRev((n) => n + 1);
            void load();
            if (started) navigate(operatorPath(id));
          }}
        />
      )}
      {created && <PasswordModal operator={created.username} password={created.password} onClose={() => setCreated(null)} />}
    </>
  );
}
