// 空间浏览：文件树，进来全部折叠，点箭头就地展开；表头可排序（同层内排），任意层勾选、跨目录累计，底部一条操作栏直接删除（不进回收站）。
// 每行带大小条（占同层的比例）。勾工作区 = 清空里面的东西，工作区和会话留着。
// 节点数据目录也能删：日志、旧引擎版本、已删账号遗留的目录；现有账号的目录展开后按账号的规则，
// 旁边「去清理」跳到账号的「空间」页签。能不能删、为什么不能删都由节点判定。
import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { spaceApi, type SpaceEntry, type SpaceTarget } from "../../api";
import ConfirmDialog from "../../components/ConfirmDialog";
import { bytes, time } from "../../components/nodeResources";
import { EmptyState, ErrorBar, Section, toast } from "../../components/ui";
import { IconChevron, IconRefresh } from "../../icons";
import { errorText, orderSummary, REASON_LABEL, SKIP_REASON, TAG_LABEL, waitOrder } from "./shared";
import "../../styles/nodes.css";
import "../../styles/settings.css";
import "../../styles/space.css";

type Target = { userId: string } | { nodeId: string };

const isUnder = (path: string, dir: string) => path.startsWith(dir + "/");

type SortKey = "name" | "kind" | "bytes" | "mtime";
const SORT_COLS: [SortKey, string][] = [["name", "名称"], ["kind", "类别"], ["bytes", "大小"], ["mtime", "修改时间"]];
const kindLabel = (e: SpaceEntry) => (e.reason && e.reason !== "root" ? REASON_LABEL[e.reason]?.[0] ?? e.reason : e.reason === "root" ? "" : TAG_LABEL[e.tag] ?? e.tag);
const sortValue = (e: SpaceEntry, key: SortKey): number | string =>
  key === "name" ? e.name : key === "kind" ? kindLabel(e) : key === "bytes" ? e.bytes : e.mtime;

export default function SpaceBrowser({ token, target, onCleaned, rev = 0 }: {
  token: string;
  target: Target;
  onCleaned?: () => void;
  /** 变了就按当前展开状态重读（外面建了工作区之类） */
  rev?: number;
}) {
  const onNode = "nodeId" in target;
  const [kids, setKids] = useState<Record<string, SpaceEntry[]>>({});
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState<Set<string>>(new Set());
  const [picked, setPicked] = useState<Map<string, SpaceEntry>>(new Map());
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const targetKey = "userId" in target ? `u:${target.userId}` : `n:${target.nodeId}`;
  const [sort, setSort] = useState<{ key: SortKey; dir: "asc" | "desc" }>({ key: "bytes", dir: "desc" });
  const openRef = useRef(open);
  openRef.current = open;

  const fetchDir = useCallback(async (path: string, refresh = false) => {
    setLoading((cur) => new Set(cur).add(path));
    try {
      const result = await spaceApi.list(token, target, path, refresh);
      setKids((cur) => ({ ...cur, [path]: result.entries }));
      return result.entries;
    } catch (e) {
      setError(errorText(e));
      return null;
    } finally {
      setLoading((cur) => { const next = new Set(cur); next.delete(path); return next; });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, targetKey]);

  /** 读根目录（refresh 时让节点重算），再把展开着的目录重读；进来时全部折叠 */
  const reload = useCallback(async (refresh: boolean) => {
    setError("");
    if (!(await fetchDir("", refresh))) return;
    await Promise.all([...openRef.current].map((p) => fetchDir(p)));
  }, [fetchDir]);

  useEffect(() => {
    setKids({});
    setPicked(new Map());
    setOpen(new Set());
    openRef.current = new Set();
    void reload(false);
  }, [reload]);

  const lastRev = useRef(rev);
  useEffect(() => {
    if (rev === lastRev.current) return;
    lastRev.current = rev;
    void reload(false);
  }, [rev, reload]);

  const toggleOpen = (entry: SpaceEntry) => {
    const next = new Set(open);
    if (next.has(entry.path)) {
      for (const p of next) if (p === entry.path || isUnder(p, entry.path)) next.delete(p);
    } else {
      next.add(entry.path);
      if (!kids[entry.path]) void fetchDir(entry.path);
    }
    setOpen(next);
  };

  const pickedUnder = (path: string) => [...picked.keys()].some((p) => isUnder(path, p));
  const togglePick = (entry: SpaceEntry) => setPicked((cur) => {
    const next = new Map(cur);
    if (next.has(entry.path)) next.delete(entry.path);
    else {
      for (const p of next.keys()) if (isUnder(p, entry.path)) next.delete(p);
      next.set(entry.path, entry);
    }
    return next;
  });

  const pickedList = [...picked.values()];
  const pickedBytes = pickedList.reduce((sum, e) => sum + e.bytes, 0);
  const pickedWorkspaces = pickedList.filter((e) => e.tag === "workspace").length;

  const clean = async () => {
    setConfirm(false);
    setBusy(true);
    try {
      const paths = [...picked.keys()];
      const goal: SpaceTarget = "userId" in target ? { user_id: target.userId, paths } : { node_id: target.nodeId, paths };
      const order = await waitOrder(token, (await spaceApi.clean(token, [goal])).id);
      const s = orderSummary(order);
      const reasons = order.results.flatMap((r) => r.skipped.map((x) => `${x.path}（${SKIP_REASON[x.reason] || x.reason}）`));
      toast(`删除 ${s.cleaned} 项，腾出 ${bytes(order.freed_bytes)}${s.skipped ? `；跳过 ${s.skipped} 项：${reasons.slice(0, 3).join("、")}` : ""}${s.failed ? `；失败 ${s.failed} 项` : ""}`, { ms: s.skipped || s.failed ? 8000 : undefined });
      setPicked(new Map());
      await reload(false);
      onCleaned?.();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const cols = 5;
  const renderLevel = (path: string, depth: number): ReactNode => {
    const entries = kids[path];
    if (!entries) {
      return <tr key={`${path}/~loading`}><td colSpan={cols} className="muted" style={{ paddingLeft: 12 + depth * 20 }}>{loading.has(path) ? "读取中…" : "读取失败"}</td></tr>;
    }
    if (!entries.length) {
      return <tr key={`${path}/~empty`}><td colSpan={cols} className="muted" style={{ paddingLeft: 12 + depth * 20 }}>空目录</td></tr>;
    }
    const total = entries.reduce((sum, e) => sum + e.bytes, 0) || 1;
    const sign = sort.dir === "asc" ? 1 : -1;
    const sorted = [...entries].sort((a, b) => {
      const x = sortValue(a, sort.key);
      const y = sortValue(b, sort.key);
      return sign * (typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), "zh-CN"));
    });
    return sorted.map((entry) => {
      const isDir = entry.type === "dir";
      const expanded = open.has(entry.path);
      const inherited = pickedUnder(entry.path);
      const selectable = !entry.protected && !inherited;
      const reason = entry.reason && entry.reason !== "root" ? REASON_LABEL[entry.reason] : null;
      const account = entry.reason === "account" ? entry.account_id : undefined;
      return (
        <Fragment key={entry.path}>
          <tr className={picked.has(entry.path) || inherited ? "space-row-picked" : undefined}>
            <td>
                {entry.reason !== "root" && (
                  <input
                    type="checkbox"
                    aria-label={`选择 ${entry.name}`}
                    disabled={!selectable && !picked.has(entry.path)}
                    checked={picked.has(entry.path) || inherited}
                    onChange={() => togglePick(entry)}
                  />
                )}
              </td>
            <td className="space-tree-name" style={{ paddingLeft: 4 + depth * 20 }}>
              {isDir ? (
                <button type="button" className="space-twisty" aria-expanded={expanded} aria-label={`${expanded ? "收起" : "展开"} ${entry.name}`} onClick={() => toggleOpen(entry)}>
                  <IconChevron className={expanded ? "" : "space-twisty-closed"} />
                </button>
              ) : <span className="space-twisty" />}
              <span className="mono space-ellipsis-name" title={entry.path} onClick={isDir ? () => toggleOpen(entry) : undefined} style={isDir ? { cursor: "pointer" } : undefined}>
                {entry.name}{isDir ? "/" : ""}
              </span>
              {entry.type === "link" && <span className="muted"> → 软链</span>}
              {account && <Link className="link space-acct" to={`/operators/${encodeURIComponent(account)}?tab=space`}>去清理</Link>}
            </td>
            <td>
              {reason ? <span className="tag" title={reason[1]}>{reason[0]}</span>
                : entry.reason === "root" ? null
                : <span className={`tag space-tag-${entry.tag}`} title={entry.tag === "workspace" ? "勾选会清空里面的文件，工作区本身和会话保留" : undefined}>{TAG_LABEL[entry.tag]}</span>}
            </td>
            <td className="r num">
              <span className="space-size">{bytes(entry.bytes)}<i style={{ width: `${Math.max(2, Math.round((entry.bytes / total) * 100))}%` }} /></span>
            </td>
            <td className="muted nw">{time(entry.mtime * 1000)}</td>
          </tr>
          {isDir && expanded && renderLevel(entry.path, depth + 1)}
        </Fragment>
      );
    });
  };

  const rootLoaded = !!kids[""];
  return (
    <Section
      title={onNode ? "节点数据目录" : "空间浏览"}
      plain
      actions={<button type="button" className="secondary sm" disabled={busy || loading.size > 0} onClick={() => void reload(true)}><IconRefresh />刷新</button>}
    >
      {error && <ErrorBar onRetry={() => void reload(false)}>{error}</ErrorBar>}
      <div className="ltable">
        <table className="mp-t space-tree">
          <thead>
            <tr>
              <th className="w-3" />
              {SORT_COLS.map(([key, label]) => (
                <th key={key} className={key === "bytes" ? "r space-size-h" : undefined} aria-sort={sort.key === key ? (sort.dir === "asc" ? "ascending" : "descending") : undefined}>
                  <button type="button" className="sortb" onClick={() => setSort((s) => ({ key, dir: s.key === key ? (s.dir === "asc" ? "desc" : "asc") : key === "bytes" || key === "mtime" ? "desc" : "asc" }))}>
                    {label}{sort.key === key ? (sort.dir === "asc" ? " ↑" : " ↓") : ""}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rootLoaded ? renderLevel("", 0) : <tr><td colSpan={cols}><EmptyState loading={loading.has("")}>读取失败</EmptyState></td></tr>}
          </tbody>
        </table>
      </div>
      {picked.size > 0 && (
        <div className="mp-dirtybar space-selbar">
          <span>已选 {picked.size} 项，共 <b className="num">{bytes(pickedBytes)}</b>{pickedWorkspaces ? `（含 ${pickedWorkspaces} 个工作区，清空里面的文件）` : ""}</span>
          <button type="button" className="quiet sm" disabled={busy} onClick={() => setPicked(new Map())}>清空选择</button>
          <button type="button" className="danger sm" disabled={busy} onClick={() => setConfirm(true)}>删除</button>
        </div>
      )}
      <ConfirmDialog
        open={confirm}
        title={`删除 ${picked.size} 项？`}
        body={`${pickedWorkspaces ? `其中 ${pickedWorkspaces} 个工作区会被清空，工作区本身和会话保留。` : ""}共 ${bytes(pickedBytes)}，直接删除，不能恢复。有进程正在用的会跳过。`}
        confirmLabel="删除"
        danger
        busy={busy}
        onConfirm={() => void clean()}
        onCancel={() => setConfirm(false)}
      />
    </Section>
  );
}
