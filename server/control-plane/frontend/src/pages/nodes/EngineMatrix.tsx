import { useAdminEvents } from "../../adminEvents";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  getEngineUpdateStatus, rollbackEngineUpdates, startEngineUpdates, type ControlPlaneNode, type EngineKey, type EngineUpdateState,
} from "../../api";
import { useAuth } from "../../auth";
import ConfirmDialog from "../../components/ConfirmDialog";
import { dotTone } from "../../components/nodeResources";
import { nodeStatus } from "../../components/NodeSelect";
import { EmptyState, MoreMenu, Section, StatusDot, toast, type Tone } from "../../components/ui";
import { elapsedText, failureText, progressOf, type Progress } from "./engineProgress";
import { ENGINE_KEYS, engineLabel, message, type Versions } from "./shared";

/** 一轮更新已结束的状态；其余状态显示更新进度。 */
const SETTLED = new Set(["applied", "rolled_back"]);
const BUSY = new Set(["pending", "downloading", "takeover"]);
const STATE_LABEL: Record<string, string> = {
  failed: "更新失败", offline: "离线，等待上线", applied: "已接管", rolled_back: "已回滚",
};
const key = (nodeId: string, engine: EngineKey) => `${nodeId}:${engine}`;

type Cell = {
  installed: string; target: string; state: string; error: string; probeError: string;
  phase: "latest" | "outdated" | "busy" | "failed" | "unknown" | "loading";
  tone: Tone; text: string;
  progress: Progress | null; elapsed: string; hint: string; retry: string;
};

/**
 * 引擎版本矩阵：行是节点、列是引擎。勾格子 / 行 / 列后「更新所选」；
 * 单格自带「更新 / 重试 / 回滚」，不用先勾选。最新版本只放在页面里：存进
 * engine.update 的 targets 会经心跳让节点自动开始更新。
 */
export default function EngineMatrix({
  nodes, latest, versions, checking, preselect, onCheck, onReloadVersions, onError,
}: {
  nodes: ControlPlaneNode[];
  latest: Record<string, string>;
  versions: Versions;
  checking: boolean;
  /** /upgrades?node=…&engine=…：进来就勾上 */
  preselect: { nodeId: string; engine: string };
  onCheck: () => void;
  onReloadVersions: () => Promise<void>;
  onError: (text: string) => void;
}) {
  const { token } = useAuth();
  const [update, setUpdate] = useState<EngineUpdateState | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState("");
  const [confirm, setConfirm] = useState<{ items: Array<{ nodeId: string; engine: EngineKey }> | null } | null>(null);
  const wasUpdating = useRef(false);
  const preselected = useRef(false);

  const loadStatus = useCallback(async () => {
    if (!token) return;
    try { setUpdate(await getEngineUpdateStatus(token)); } catch (reason) { onError(message(reason)); }
  }, [token, onError]);
  useEffect(() => { void loadStatus(); }, [loadStatus]);
  useAdminEvents(token, (topic) => topic === "engine-updates" || topic === "nodes", () => void loadStatus());

  const updating = Object.values(update?.nodes || {}).some((per) => Object.values(per || {}).some((item) => !!item?.state && BUSY.has(item.state)));
  const roundStats = useMemo(() => {
    const entries = Object.values(update?.nodes || {}).flatMap((per) => Object.values(per || {}));
    return {
      total: entries.length,
      done: entries.filter((item) => item?.state === "applied").length,
      failed: entries.filter((item) => item?.state === "failed").length,
    };
  }, [update]);
  const stats = useRef(roundStats);
  stats.current = roundStats;
  useEffect(() => {
    if (wasUpdating.current && !updating) {
      void onReloadVersions();
      const { done, failed } = stats.current;
      toast(failed ? `引擎更新结束：${done} 项成功，${failed} 项失败（失败原因见表格）` : `引擎更新完成：${done} 项成功`, { ms: 8000 });
    }
    wasUpdating.current = updating;
  }, [updating, onReloadVersions]);
  const busyEngines = useMemo(() => new Set(ENGINE_KEYS.filter((engine) => Object.values(update?.nodes || {}).some((per) => {
    const state = per?.[engine]?.state;
    return !!state && BUSY.has(state);
  }))), [update]);
  const locked = updating ? "有更新正在进行，结束后才能再发起" : "";

  // 从节点页「引擎」入口过来：把那台节点（或那台的某个引擎）勾上。
  useEffect(() => {
    if (preselected.current || !preselect.nodeId || !nodes.length) return;
    preselected.current = true;
    if (!nodes.some((node) => node.id === preselect.nodeId)) return;
    const engines = ENGINE_KEYS.filter((engine) => !preselect.engine || engine === preselect.engine);
    setPicked(new Set(engines.map((engine) => key(preselect.nodeId, engine))));
  }, [preselect, nodes]);

  const cell = useCallback((nodeId: string, engine: EngineKey): Cell => {
    const status = update?.nodes?.[nodeId]?.[engine] || {};
    const installed = versions[nodeId]?.[engine] || "";
    const target = status.target_version || "";
    const state = status.state || "";
    const probeError = versions[nodeId]?.error || "";
    const error = status.error || "";
    const inProgress = !!state && !SETTLED.has(state) && !(installed && installed === target);
    const base = { installed, target, state, error, probeError, progress: null, elapsed: "", hint: "", retry: "" };
    if (inProgress) {
      const failed = state === "failed";
      const running = BUSY.has(state);
      const progress = running ? progressOf(status) : null;
      const to = target ? ` → ${target}` : "";
      return {
        ...base, phase: failed ? "failed" : "busy", tone: failed ? "bad" : "warn",
        text: progress ? `${progress.label}${to}` : `${STATE_LABEL[state] || state}${to}`,
        progress, elapsed: running && state !== "pending" ? elapsedText(status) : "",
        ...(failed ? failureText(status) : {}),
      };
    }
    if (!installed) return checking ? { ...base, phase: "loading", tone: "off", text: "读取中…" } : { ...base, phase: "unknown", tone: "off", text: "版本未知" };
    if (latest[engine] && installed !== latest[engine]) return { ...base, phase: "outdated", tone: "warn", text: `可更新到 ${latest[engine]}` };
    return { ...base, phase: "latest", tone: "ok", text: latest[engine] ? "已是最新" : "" };
  }, [update, versions, latest, checking]);

  const cells = useMemo(() => nodes.flatMap((node) => ENGINE_KEYS.map((engine) => ({ nodeId: node.id, engine, ...cell(node.id, engine) }))), [nodes, cell]);
  const outdated = cells.filter((item) => item.phase === "outdated" || item.phase === "failed");
  const upToDate = cells.length > 0 && !!latest.claude && !!latest.codex && cells.every((item) => item.phase === "latest");
  const nameOf = (id: string) => nodes.find((node) => node.id === id)?.name || id;

  const toggle = (ids: string[], on: boolean) => setPicked((current) => {
    const next = new Set(current);
    ids.forEach((id) => (on ? next.add(id) : next.delete(id)));
    return next;
  });
  const rowIds = (nodeId: string) => ENGINE_KEYS.map((engine) => key(nodeId, engine));
  const colIds = (engine: EngineKey) => nodes.map((node) => key(node.id, engine));
  const allChecked = (ids: string[]) => ids.length > 0 && ids.every((id) => picked.has(id));
  const someChecked = (ids: string[]) => ids.some((id) => picked.has(id));
  const check = (ids: string[], label: string) => (
    <input type="checkbox" aria-label={label} checked={allChecked(ids)} ref={(el) => { if (el) el.indeterminate = !allChecked(ids) && someChecked(ids); }} onChange={(event) => toggle(ids, event.target.checked)} />
  );

  const pickedItems = cells.filter((item) => picked.has(key(item.nodeId, item.engine))).map(({ nodeId, engine }) => ({ nodeId, engine }));
  const ask = (items: Array<{ nodeId: string; engine: EngineKey }> | null) => setConfirm({ items });
  const confirmItems = confirm?.items ?? cells.map(({ nodeId, engine }) => ({ nodeId, engine }));

  const start = async () => {
    if (!token || !confirm) return;
    const { items } = confirm;
    setConfirm(null); setBusy("start");
    try {
      if (!items) setUpdate(await startEngineUpdates(token));
      else {
        // 接口按「引擎 × 节点」下发，所选按引擎分组，各发一次。
        for (const engine of ENGINE_KEYS) {
          const nodeIds = items.filter((item) => item.engine === engine).map((item) => item.nodeId);
          if (nodeIds.length) setUpdate(await startEngineUpdates(token, { engines: [engine], nodeIds }));
        }
      }
      setPicked(new Set());
      toast("已下发引擎更新");
    } catch (reason) { onError(message(reason)); } finally { setBusy(""); }
  };
  const rollback = async (engine: EngineKey, nodeId?: string) => {
    if (!token) return;
    setBusy(`rollback:${engine}:${nodeId || ""}`);
    try { setUpdate(await rollbackEngineUpdates(token, engine, nodeId)); toast("已下发回滚"); } catch (reason) { onError(message(reason)); } finally { setBusy(""); }
  };

  const confirmByEngine = ENGINE_KEYS.map((engine) => ({ engine, rows: confirmItems.filter((item) => item.engine === engine) })).filter((group) => group.rows.length);

  const unknown = cells.filter((item) => item.phase === "unknown").length;
  const loadingCells = cells.filter((item) => item.phase === "loading").length;
  const summary = picked.size ? `已选 ${picked.size} 项` : loadingCells ? "正在读取各节点的引擎版本…" : outdated.length ? `${outdated.length} 项可更新` : unknown ? `${unknown} 项读不到版本` : upToDate ? "全部是最新" : "";
  return <>
    <Section
      title="引擎版本"
      desc={<span className="nw-desc-row">
        {summary}
        {updating && <StatusDot tone="warn">更新进行中（{roundStats.done + roundStats.failed}/{roundStats.total} 项已结束{roundStats.failed ? `，${roundStats.failed} 项失败` : ""}）</StatusDot>}
        {!updating && roundStats.total > 0 && roundStats.failed > 0 && <StatusDot tone="bad">上一轮 {roundStats.failed} 项失败，可在表格里重试</StatusDot>}
      </span>}
      flush
      actions={<>
        {outdated.length > 0 && <button type="button" className="quiet sm" onClick={() => toggle(outdated.map((item) => key(item.nodeId, item.engine)), true)}>勾选全部可更新</button>}
        {picked.size > 0 && <button type="button" className="quiet sm" onClick={() => setPicked(new Set())}>清除选择</button>}
        <button type="button" className="secondary" disabled={checking} onClick={onCheck}>{checking ? "检查中…" : "检查更新"}</button>
        <button type="button" className="secondary" title={locked || undefined} disabled={!!busy || updating || !cells.length || upToDate} onClick={() => ask(null)}>全部更新</button>
        <button type="button" title={locked || undefined} disabled={!!busy || updating || !picked.size} onClick={() => ask(pickedItems)}>{busy === "start" ? "下发中…" : `更新所选${picked.size ? `（${picked.size}）` : ""}`}</button>
      </>}
    >
      <div className="nw-mx-wrap">
        <div className="nw-mx th">
          <span>{check(cells.map((item) => key(item.nodeId, item.engine)), "选择全部")}</span>
          <span>节点</span>
          {ENGINE_KEYS.map((engine) => <span key={engine} className="nw-mx-col">
            {check(colIds(engine), `选择 ${engineLabel(engine)} 整列`)}
            <b>{engineLabel(engine)}</b>
            <span className="nw-sub">最新 <span className="mono">{latest[engine] || (checking ? "检查中…" : "未检查")}</span></span>
            {update?.nodes && <MoreMenu small label={`${engineLabel(engine)} 的更多操作`} items={[{ key: "rollback", label: `回滚所有节点的 ${engineLabel(engine)}`, danger: true, disabled: !!busy || busyEngines.has(engine), onClick: () => void rollback(engine) }]} />}
          </span>)}
        </div>
        {nodes.map((node) => {
          const status = nodeStatus(node);
          return <div key={node.id} className={`nw-mx${preselect.nodeId === node.id ? " hl" : ""}`}>
            <span>{check(rowIds(node.id), `选择 ${node.name} 整行`)}</span>
            <span className="nw-mx-node">
              <b>{node.name}</b>
              <StatusDot tone={dotTone(status.tone)}>{status.label}</StatusDot>
            </span>
            {ENGINE_KEYS.map((engine) => {
              const item = cell(node.id, engine);
              const id = key(node.id, engine);
              return <span key={engine} className={`nw-mx-cell ${item.phase}`} title={item.probeError || item.error || undefined}>
                <input type="checkbox" aria-label={`选择 ${node.name} 的 ${engineLabel(engine)}`} checked={picked.has(id)} onChange={(event) => toggle([id], event.target.checked)} />
                <span className="nw-mx-body">
                  <span className="nw-mx-ver mono">{item.installed || "—"}</span>
                  <StatusDot tone={item.tone}>{item.text}</StatusDot>
                  {item.progress && <>
                    <span className="nw-track"><i className={item.progress.percent === null ? "ind" : undefined} style={item.progress.percent === null ? undefined : { width: `${item.progress.percent}%` }} /></span>
                    <span className="nw-sub">{[item.progress.percent !== null && `${item.progress.percent}%`, item.progress.meta, item.elapsed].filter(Boolean).join(" · ")}</span>
                  </>}
                  {item.phase === "failed" && <>
                    {item.hint && <span className="nw-sub bad">{item.hint}</span>}
                    {item.retry && <span className="nw-sub">{item.retry}</span>}
                  </>}
                </span>
                <span className="nw-mx-acts">
                  {item.phase === "outdated" && <button type="button" className="secondary sm" title={locked || undefined} disabled={!!busy || updating} onClick={() => ask([{ nodeId: node.id, engine }])}>更新</button>}
                  {item.phase === "failed" && <button type="button" className="secondary sm" title={locked || undefined} disabled={!!busy || updating} onClick={() => ask([{ nodeId: node.id, engine }])}>重试</button>}
                  {!!item.state && item.phase !== "busy" && <button type="button" className="quiet sm" title={`回滚 ${node.name} 的 ${engineLabel(engine)}`} disabled={!!busy || busyEngines.has(engine)} onClick={() => void rollback(engine, node.id)}>回滚</button>}
                </span>
              </span>;
            })}
          </div>;
        })}
        {!nodes.length && <EmptyState>还没有节点</EmptyState>}
      </div>
    </Section>

    <ConfirmDialog
      open={!!confirm}
      title={confirm?.items ? `更新 ${confirm.items.length} 项引擎` : "更新所有节点的全部引擎"}
      danger
      busy={!!busy}
      confirmLabel="开始更新"
      body={<>
        {confirmByEngine.map((group) => <p key={group.engine}>
          <b>{engineLabel(group.engine)}</b>（{latest[group.engine] ? `→ ${latest[group.engine]}` : "最新版"}）：{group.rows.map((row) => `${nameOf(row.nodeId)} ${versions[row.nodeId]?.[group.engine] || "版本未知"}`).join("、")}
        </p>)}
        <p>对应引擎正在跑的任务会中断。继续吗？</p>
      </>}
      onConfirm={() => void start()}
      onCancel={() => setConfirm(null)}
    />
  </>;
}
