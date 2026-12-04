import { useAdminEvents } from "../adminEvents";
// 团队空间：/teams 是空间列表页，/teams/:spaceId 是详情页（成员 / 数字员工 / 兜底操作）。两个视图共用同一份数据加载与刷新。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { getTeamSpace, listOperators, listTeamSpaces, type ControlPlaneOperator, type TeamSpaceDetail, type TeamSpaceSummary } from "../api";
import { useAuth } from "../auth";
import { BackLink, DetailPage, EmptyState, ErrorBar, PageBody, PageHeader } from "../components/ui";
import { IconRefresh } from "../icons";
import "../styles/teams.css";
import { message } from "./operatorShared";
import SpaceDetail from "./teams/SpaceDetail";
import SpaceList from "./teams/SpaceList";


export default function TeamSpacesPage() {
  const { token } = useAuth();
  const navigate = useNavigate();
  const { spaceId: selectedId = "" } = useParams();
  const [spaces, setSpaces] = useState<TeamSpaceSummary[]>([]);
  const [operators, setOperators] = useState<ControlPlaneOperator[]>([]);
  const [detail, setDetail] = useState<TeamSpaceDetail | null>(null);
  const [detailErr, setDetailErr] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const detailSeq = useRef(0);

  const load = useCallback(async () => {
    if (!token) return;
    const mine = ++seq.current;
    setBusy(true);
    try {
      const [list, ops] = await Promise.all([listTeamSpaces(token), listOperators(token)]);
      if (mine !== seq.current) return;
      setSpaces(list);
      setOperators(ops);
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

  const loadDetail = useCallback(async () => {
    if (!token || !selectedId) return;
    const mine = ++detailSeq.current;
    try {
      const d = await getTeamSpace(token, selectedId);
      if (mine === detailSeq.current) {
        setDetail(d);
        setDetailErr("");
      }
    } catch (e) {
      // 已有详情时刷新失败只记错误，页面上留着旧内容加一条提示；首次加载失败（detail 为空）才整页报错
      if (mine === detailSeq.current) setDetailErr(message(e));
    }
  }, [token, selectedId]);

  const reload = useCallback(() => void Promise.all([load(), loadDetail()]), [load, loadDetail]);

  useEffect(() => void load(), [load]);
  useEffect(() => {
    setDetail(null);
    setDetailErr("");
    void loadDetail();
  }, [loadDetail]);
  useAdminEvents(token, (topic) => topic === "team-spaces" || topic === "operators", reload);

  const orphans = useMemo(() => operators.filter((o) => o.kind === "ai" && o.employee === null), [operators]);
  const humans = useMemo(() => operators.filter((o) => o.kind !== "ai" && o.active), [operators]);

  if (selectedId) {
    return (
      <DetailPage>
        <BackLink to="/teams">团队空间</BackLink>
        {!token ? null : detail ? (
          <>
            {detailErr && <ErrorBar onRetry={() => void loadDetail()}>刷新团队空间失败：{detailErr}</ErrorBar>}
            <SpaceDetail
              key={detail.space.id}
              token={token}
              detail={detail}
              humans={humans}
              onChanged={reload}
              onDeleted={() => { navigate("/teams", { replace: true }); void load(); }}
            />
          </>
        ) : detailErr ? (
          <EmptyState>读取团队空间失败：{detailErr}。可能已被删除，或链接不对。</EmptyState>
        ) : (
          <EmptyState loading />
        )}
      </DetailPage>
    );
  }

  return (
    <>
      <PageHeader
        title="团队空间"
        count={loaded ? spaces.length : undefined}
        busy={busy && loaded}
        actions={<button type="button" className="secondary" disabled={busy} onClick={reload}><IconRefresh />刷新</button>}
      />
      <PageBody>
        {error && <ErrorBar onRetry={reload}>{error}</ErrorBar>}
        {token && !(error && !spaces.length) && <SpaceList token={token} spaces={spaces} orphans={orphans} loaded={loaded} onChanged={reload} />}
      </PageBody>
    </>
  );
}
