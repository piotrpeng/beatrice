import { useAdminEvents } from "../../adminEvents";
import { ChangeEvent, DragEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  deleteNodeImage, getNodeUpgradeLog, getNodeUpgradeOverview, startNodeUpgrade,
  type ControlPlaneNode, type NodeImage, type NodeUpgradeOverview,
} from "../../api";
import { useAuth } from "../../auth";
import ConfirmDialog from "../../components/ConfirmDialog";
import Modal from "../../components/Modal";
import { bytes, dotTone } from "../../components/nodeResources";
import { nodeStatus } from "../../components/NodeSelect";
import { Copyable, EmptyState, RelTime, Section, StatusDot, toast, type Tone } from "../../components/ui";
import { IconUpload } from "../../icons";
import { message } from "./shared";
import { Note } from "./widgets";

const IMAGE_NAME = /^kwork-execution-node-(.+)\.tar$/;
const JOB_LABEL: Record<string, [string, Tone]> = {
  queued: ["等待执行器领取", "warn"], running: ["执行中", "warn"], succeeded: ["已完成", "ok"], failed: ["失败", "bad"],
};

function versionParts(version: string) { return version.split(/[.-]/).map((part) => (/^\d+$/.test(part) ? Number(part) : part)); }
/** 只用来提示「这是降级」，比较主次补丁号即可。 */
function isOlder(version: string, than: string | null | undefined) {
  if (!than) return false;
  const [a, b] = [versionParts(version), versionParts(than)];
  for (let i = 0; i < 3; i += 1) {
    if (typeof a[i] === "number" && typeof b[i] === "number" && a[i] !== b[i]) return (a[i] as number) < (b[i] as number);
  }
  return false;
}

type Wizard = { step: 1 | 2 | 3; version: string; nodeIds: Set<string>; ack: boolean };
const STEPS = ["选版本", "选节点", "核对并确认"];

/** 节点镜像：各节点当前版本、执行器状态、镜像列表与上传、三步升级向导、最近任务进度与日志。 */
export default function NodeImages({
  nodes, preselect, onError,
}: {
  nodes: ControlPlaneNode[];
  /** /upgrades?node=…&action=image：直接打开向导并勾上这台节点 */
  preselect: { nodeId: string; open: boolean };
  onError: (text: string) => void;
}) {
  const { token } = useAuth();
  const [overview, setOverview] = useState<NodeUpgradeOverview | null>(null);
  const [upload, setUpload] = useState<{ version: string; progress: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [wizard, setWizard] = useState<Wizard | null>(null);
  const [starting, setStarting] = useState(false);
  const [deleting, setDeleting] = useState<NodeImage | null>(null);
  const [jobId, setJobId] = useState("");
  const [log, setLog] = useState<{ jobId: string; text: string; offset: number }>({ jobId: "", text: "", offset: 0 });
  const logRef = useRef(log); logRef.current = log;
  const opened = useRef(false);

  const load = useCallback(async () => {
    if (!token) return;
    try { setOverview(await getNodeUpgradeOverview(token)); } catch (reason) { onError(message(reason)); }
  }, [token, onError]);
  useEffect(() => { void load(); }, [load]);
  useAdminEvents(token, (topic) => topic === "node-upgrades", () => void load());

  const images = useMemo(() => [...(overview?.images || [])].sort((a, b) => b.uploaded_at.localeCompare(a.uploaded_at)), [overview]);
  const jobs = overview?.jobs || [];
  const job = jobs.find((item) => item.id === jobId) || jobs[0];
  const active = (item?: { status: string }) => !!item && (item.status === "queued" || item.status === "running");
  const anyActive = jobs.some(active);
  const nameOf = (id: string) => nodes.find((node) => node.id === id)?.name || id;

  const [logRevision, advanceLog] = useState(0);
  const selectedJobId = job?.id;
  useAdminEvents(token,
    (topic, id) => topic === "node-upgrades" || (topic === "node-upgrade-log" && id === selectedJobId),
    () => advanceLog((revision) => revision + 1));
  useEffect(() => {
    if (!token || !selectedJobId) return;
    let alive = true;
    const current = logRef.current.jobId === selectedJobId
      ? logRef.current : { jobId: selectedJobId, text: "", offset: 0 };
    void getNodeUpgradeLog(token, selectedJobId, current.offset).then((chunk) => {
      if (!alive) return;
      const next = { jobId: selectedJobId, text: current.text + chunk.text, offset: chunk.offset };
      logRef.current = next;
      setLog(next);
    }, (reason) => { if (alive) onError(message(reason)); });
    return () => { alive = false; };
  }, [token, selectedJobId, logRevision, onError]);

  const openWizard = useCallback((version?: string, nodeIds?: string[]) => {
    const chosen = version || images[0]?.version || "";
    setWizard({ step: version ? 2 : 1, version: chosen, nodeIds: new Set(nodeIds ?? []), ack: false });
  }, [images]);
  useEffect(() => {
    if (opened.current || !preselect.open || !overview || !nodes.length) return;
    opened.current = true;
    if (nodes.some((node) => node.id === preselect.nodeId)) openWizard(undefined, [preselect.nodeId]);
  }, [preselect, overview, nodes, openWizard]);

  const sendFiles = async (files: File[]) => {
    if (!token) return;
    const tar = files.find((file) => IMAGE_NAME.test(file.name));
    const sig = files.find((file) => tar && file.name === `${tar.name}.sig`);
    if (!tar || !sig) { onError("请同时选中发布包 images/ 下的 kwork-execution-node-<版本>.tar 和同名 .sig 签名文件"); return; }
    const version = IMAGE_NAME.exec(tar.name)![1];
    const signature = (await sig.text()).trim();
    setUpload({ version, progress: 0 });
    const request = new XMLHttpRequest();
    request.open("PUT", `/admin/node-images/${encodeURIComponent(version)}`);
    request.setRequestHeader("Authorization", `Bearer ${token}`);
    request.setRequestHeader("X-Release-Signature", signature);
    request.upload.onprogress = (progress) => {
      if (progress.lengthComputable) setUpload({ version, progress: Math.round((progress.loaded / progress.total) * 100) });
    };
    request.onload = () => {
      setUpload(null);
      if (request.status >= 200 && request.status < 300) { toast(`镜像 ${version} 已上传`); void load(); return; }
      let body: any = {};
      try { body = JSON.parse(request.responseText || "{}"); } catch { body = {}; }
      onError(`上传失败：${body?.detail?.error || body?.error || request.statusText}`);
    };
    request.onerror = () => { setUpload(null); onError("网络错误，上传失败"); };
    request.send(tar);
  };
  const onPick = (event: ChangeEvent<HTMLInputElement>) => { const files = [...(event.target.files || [])]; event.target.value = ""; void sendFiles(files); };
  const onDrop = (event: DragEvent) => { event.preventDefault(); setDragging(false); if (!upload) void sendFiles([...event.dataTransfer.files]); };

  const onDelete = async () => {
    if (!token || !deleting) return;
    const target = deleting; setDeleting(null);
    try { setOverview(await deleteNodeImage(token, target.version)); toast(`镜像 ${target.version} 已删除`); } catch (reason) { onError(message(reason)); }
  };

  const chosenImage = images.find((image) => image.version === wizard?.version);
  const chosenNodes = nodes.filter((node) => wizard?.nodeIds.has(node.id));
  const downgrade = !!wizard && chosenNodes.some((node) => isOlder(wizard.version, node.server_version));
  const start = async () => {
    if (!token || !wizard) return;
    setStarting(true);
    try {
      const created = await startNodeUpgrade(token, wizard.version, [...wizard.nodeIds]);
      setWizard(null); setJobId(created.id); await load();
    } catch (reason) { onError(message(reason)); } finally { setStarting(false); }
  };
  const toggleNode = (id: string) => setWizard((current) => {
    if (!current) return current;
    const nodeIds = new Set(current.nodeIds);
    if (nodeIds.has(id)) nodeIds.delete(id); else nodeIds.add(id);
    return { ...current, nodeIds };
  });
  const inUse = (version: string) => nodes.filter((node) => node.server_version === version).length;

  const seen = overview?.upgrader.last_seen_at ? new Date(overview.upgrader.last_seen_at).getTime() : 0;
  const executorOnline = Date.now() - seen < 30000;
  const canNext = !!wizard && (wizard.step === 1 ? !!wizard.version : wizard.step === 2 ? wizard.nodeIds.size > 0 : wizard.ack);

  const executorNote = overview && !overview.upgrader.configured
    ? "控制面没有配置执行器令牌（AWB_UPGRADER_TOKEN），升级任务不会被执行。按 CP 部署手册部署 Node 升级执行器后再用。"
    : overview?.upgrader.configured && !executorOnline ? `执行器${seen ? "已失联" : "还没连上控制面"}，发起的升级会一直排队，直到它上线。` : "";

  const latest = images[0]?.version;
  const versionKinds = new Set(nodes.map((node) => node.server_version || "")).size;

  return <>
    <Section
      title="节点版本"
      desc={versionKinds > 1 && <span className="nw-sub bad">节点版本不一致，请统一到控制面版本。</span>}
      flush
    >
      <div className="nw-tw"><table className="nw-table">
        <thead><tr><th>节点</th><th>状态</th><th>当前版本</th><th>最后心跳</th><th /></tr></thead>
        <tbody>
          {nodes.map((node) => {
            const status = nodeStatus(node);
            return <tr key={node.id}>
              <td className="main">{node.name}</td>
              <td><StatusDot tone={dotTone(status.tone)}>{status.label}</StatusDot></td>
              <td>
                <span className="mono">{node.server_version || <span className="faint">未知</span>}</span>
                {latest && isOlder(node.server_version || "", latest) && <span className="nw-sub"> · 可升级到 <span className="mono">{latest}</span></span>}
              </td>
              <td>{node.last_heartbeat_at ? <RelTime value={node.last_heartbeat_at} /> : <span className="faint">—</span>}</td>
              <td className="nw-acts">
                <button type="button" className="secondary sm" disabled={!images.length || anyActive} title={anyActive ? "有升级任务在进行" : !images.length ? "先上传节点镜像" : undefined} onClick={() => openWizard(undefined, [node.id])}>升级…</button>
              </td>
            </tr>;
          })}
        </tbody>
      </table></div>
      {!nodes.length && <EmptyState>还没有节点</EmptyState>}
    </Section>

    <Section
      title="节点镜像"
      desc={<span className="nw-desc-row">
        {overview?.upgrader.configured
          ? <StatusDot tone={executorOnline ? "ok" : "bad"}>升级执行器 {executorOnline ? "在线" : "离线"}{seen ? <> · 最后心跳 <RelTime value={overview.upgrader.last_seen_at} /></> : ""}</StatusDot>
          : <StatusDot tone="bad">升级执行器未配置</StatusDot>}
        <span>仅支持上传已签名的镜像包</span>
      </span>}
      flush
      actions={<>
        <button type="button" className="secondary" disabled={!images.length || anyActive} onClick={() => openWizard()}>升级节点…</button>
        <label className={`btn file-button ${upload ? "disabled" : ""}`}>
          <IconUpload />{upload ? `上传 ${upload.version} ${upload.progress}%` : "上传节点镜像"}
          <input type="file" multiple accept=".tar,.sig" disabled={!!upload} onChange={onPick} />
        </label>
      </>}
    >
      {executorNote && <Note pad value={executorNote} />}
      <div className="nw-tw"><table className="nw-table">
        <thead><tr><th>版本</th><th className="r">大小</th><th>SHA256</th><th>上传时间</th><th>在用节点</th><th /></tr></thead>
        <tbody>
          {images.map((image) => <tr key={image.version}>
            <td className="main mono">{image.version}</td>
            <td className="r">{bytes(image.size)}</td>
            <td><Copyable text={image.sha256}>{image.sha256.slice(0, 12)}…</Copyable></td>
            <td><RelTime value={image.uploaded_at} /></td>
            <td>{inUse(image.version) ? `${inUse(image.version)} 台` : <span className="faint">—</span>}</td>
            <td className="nw-acts">
              <button type="button" className="sm" disabled={anyActive} title={anyActive ? "有升级任务在进行" : undefined} onClick={() => openWizard(image.version)}>升级到此版本</button>
              <button type="button" className="secondary sm" disabled={jobs.some((item) => active(item) && item.version === image.version)} onClick={() => setDeleting(image)}>删除</button>
            </td>
          </tr>)}
        </tbody>
      </table></div>
      {!images.length && <EmptyState>还没有上传节点镜像</EmptyState>}
    </Section>

    <div className={`nw-drop${dragging ? " on" : ""}`} onDragOver={(event) => { event.preventDefault(); if (!upload) setDragging(true); }} onDragLeave={() => setDragging(false)} onDrop={onDrop}>
      {upload ? <div className="nw-upload"><div className="nw-track"><i style={{ width: `${upload.progress}%` }} /></div><span>正在上传 <span className="mono">{upload.version}</span> · {upload.progress}%</span></div>
        : <span>把发布包 <span className="mono">images/</span> 里的 <span className="mono">kwork-execution-node-&lt;版本&gt;.tar</span> 和同名 <span className="mono">.sig</span> 一起拖到这里上传</span>}
    </div>

    {job && <Section
      title="升级任务"
      actions={jobs.length > 1 ? <select aria-label="选择任务" value={job.id} onChange={(event) => setJobId(event.target.value)}>
        {jobs.map((item) => <option key={item.id} value={item.id}>{item.version} · {new Date(item.created_at).toLocaleString("zh-CN", { hour12: false })}</option>)}
      </select> : undefined}
    >
      <div className="nw-job">
        <StatusDot tone={JOB_LABEL[job.status][1]}>{JOB_LABEL[job.status][0]}</StatusDot>
        <span>升级到 <b className="mono">{job.version}</b></span>
        <span className="nw-sub">发起于 <RelTime value={job.created_at} />{job.finished_at ? <> · 结束于 <RelTime value={job.finished_at} /></> : null}</span>
      </div>
      <div className="nw-job-nodes">
        {job.node_ids.map((id) => {
          const result = job.results[id];
          return <StatusDot key={id} tone={result ? (result === "succeeded" ? "ok" : "bad") : "warn"}>{nameOf(id)} {result ? (result === "succeeded" ? "已升级" : "失败") : active(job) ? "进行中" : "未完成"}</StatusDot>;
        })}
      </div>
      {job.error && <p className="err">{job.error}</p>}
      <pre className="mono nw-log">{log.jobId === job.id && log.text ? log.text : "暂无日志"}</pre>
    </Section>}

    <Modal open={!!wizard} title="升级节点" onClose={() => !starting && setWizard(null)} footer={wizard && <>
      <button type="button" className="secondary" disabled={starting} onClick={() => setWizard(null)}>取消</button>
      {wizard.step > 1 && <button type="button" className="secondary" disabled={starting} onClick={() => setWizard({ ...wizard, step: (wizard.step - 1) as 1 | 2 })}>上一步</button>}
      {wizard.step < 3
        ? <button type="button" disabled={!canNext} onClick={() => setWizard({ ...wizard, step: (wizard.step + 1) as 2 | 3 })}>下一步</button>
        : <button type="button" disabled={!canNext || starting} onClick={() => void start()}>{starting ? "下发中…" : `开始升级 ${chosenNodes.length} 台`}</button>}
    </>}>
      {wizard && <div className="nw-wiz">
        <ol className="nw-steps">{STEPS.map((label, index) => <li key={label} className={wizard.step === index + 1 ? "on" : wizard.step > index + 1 ? "done" : ""}><span>{index + 1}</span>{label}</li>)}</ol>
        {wizard.step === 1 && <div className="nw-pick">
          {images.map((image) => <label key={image.version} className={`nw-opt${wizard.version === image.version ? " on" : ""}`}>
            <input type="radio" name="image" checked={wizard.version === image.version} onChange={() => setWizard({ ...wizard, version: image.version })} />
            <span className="mono">{image.version}</span>
            <span className="nw-sub">{bytes(image.size)} · 上传于 <RelTime value={image.uploaded_at} />{inUse(image.version) ? ` · ${inUse(image.version)} 台在用` : ""}</span>
          </label>)}
          {!images.length && <EmptyState>还没有上传节点镜像</EmptyState>}
        </div>}
        {wizard.step === 2 && <div className="nw-pick">
          <div className="nw-pick-bar">
            <span className="nw-sub">升级到 <span className="mono">{wizard.version}</span> · 已选 {wizard.nodeIds.size} / {nodes.length}</span>
            <span>
              <button type="button" className="quiet sm" onClick={() => setWizard({ ...wizard, nodeIds: new Set(nodes.filter((node) => node.server_version !== wizard.version).map((node) => node.id)) })}>选择版本不同的</button>
              <button type="button" className="quiet sm" onClick={() => setWizard({ ...wizard, nodeIds: new Set(nodes.map((node) => node.id)) })}>全选</button>
              <button type="button" className="quiet sm" onClick={() => setWizard({ ...wizard, nodeIds: new Set() })}>清空</button>
            </span>
          </div>
          {nodes.map((node) => {
            const status = nodeStatus(node);
            return <label key={node.id} className={`nw-opt${wizard.nodeIds.has(node.id) ? " on" : ""}`}>
              <input type="checkbox" checked={wizard.nodeIds.has(node.id)} onChange={() => toggleNode(node.id)} />
              <b>{node.name}</b>
              <StatusDot tone={dotTone(status.tone)}>{status.label}</StatusDot>
              <span className="nw-sub mono">{node.server_version || "版本未知"}</span>
              {node.server_version === wizard.version && <span className="nw-sub">已是该版本</span>}
              {isOlder(wizard.version, node.server_version) && <span className="nw-sub bad">降级</span>}
            </label>;
          })}
        </div>}
        {wizard.step === 3 && <div className="nw-confirm">
          <p>把 <b>{chosenNodes.length}</b> 台节点升级到 <b className="mono">{wizard.version}</b>{chosenImage ? `（${bytes(chosenImage.size)}）` : ""}：</p>
          <ul>{chosenNodes.map((node) => <li key={node.id}>{node.name} <span className="mono nw-sub">{node.server_version || "版本未知"} → {wizard.version}</span></li>)}</ul>
          <div className="nw-warns">
            <p>这些节点会先全部停服，再一起换成新版本；哪台起不来会自动换回原来的镜像。</p>
            <p>节点上正在跑的会话和任务会中断。</p>
            <p>开始前请先暂停用户访问，并让 DBA 备份数据库。</p>
            {downgrade && <p className="err">包含降级。如果新版本改过表结构，旧版本起不来，会被自动换回。</p>}
          </div>
          <label className="nw-ack"><input type="checkbox" checked={wizard.ack} onChange={(event) => setWizard({ ...wizard, ack: event.target.checked })} />我已暂停用户访问，并已让 DBA 备份数据库</label>
        </div>}
      </div>}
    </Modal>

    <ConfirmDialog open={!!deleting} title={`删除镜像 ${deleting?.version || ""}？`} danger confirmLabel="删除" body="镜像文件会从控制面删除，需要时得重新上传。" onConfirm={() => void onDelete()} onCancel={() => setDeleting(null)} />
  </>;
}
