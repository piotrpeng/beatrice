import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { deleteNode, updateNode } from "../../api";
import { useAuth } from "../../auth";
import ConfirmDialog from "../../components/ConfirmDialog";
import { LIMITS } from "../../fieldLimits";
import { bytes, count, dotTone, list, normalizeUser, number, pick, sum, time } from "../../components/nodeResources";
import { nodeStatus } from "../../components/NodeSelect";
import { AsideStat, Copyable, DetailLayout, ErrorBar, InlineText, Meter, MoreMenu, Prop, PropGroup, RelTime, StatusDot, toast } from "../../components/ui";
import { IconRefresh } from "../../icons";
import AccountsTab from "./AccountsTab";
import EnginesTab from "./EnginesTab";
import SessionsTab from "./SessionsTab";
import NodeUsageLeader from "./NodeUsageLeader";
import SpaceBrowser from "../space/SpaceBrowser";
import { configSyncWarning, cpuOf, message, ratio, snapshotStale, system, type NodeRow, type Versions } from "./shared";
import { Note } from "./widgets";

export type Tab = "accounts" | "sessions" | "engines" | "data";
export const TABS: Array<{ id: Tab; label: string }> = [
  { id: "accounts", label: "账号" }, { id: "sessions", label: "会话" }, { id: "engines", label: "引擎与认证" }, { id: "data", label: "数据目录" },
];
/** 旧链接 ?tab=auth 落到「引擎与认证」；其余不认识的值（含已取消的 config / overview）落到默认页签。 */
export function parseTab(value: string | null): Tab {
  if (value === "auth") return "engines";
  return TABS.find((item) => item.id === value)?.id ?? "accounts";
}

export default function NodeDetail({
  row, latest, versions, collecting, tab, onTab, onCollect, onReload, onDeleted, onDeploy,
}: {
  row: NodeRow;
  latest: Record<string, string>;
  versions: Versions;
  collecting: boolean;
  tab: Tab;
  onTab: (tab: Tab) => void;
  onCollect: () => Promise<void>;
  onReload: () => Promise<void>;
  onDeleted: () => void;
  onDeploy: (mode: "adopt" | "reinstall") => void;
}) {
  const { token } = useAuth();
  const navigate = useNavigate();
  const node = row.node;
  const [reloadKey, setReloadKey] = useState(0);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const status = nodeStatus(node);
  const stale = snapshotStale(row);
  const host = system(row);
  const operators = useMemo(() => list(row.snapshot, "operators"), [row.snapshot]);
  const users = useMemo(() => operators.map(normalizeUser), [operators]);
  const cpu = cpuOf(host), mem = ratio(host, "memory"), disk = ratio(host, "disk");
  const sessionCount = sum(users.map((user) => user.sessionCount));
  const processCount = sum(users.map((user) => user.processes));
  const usersCount = Number(node.users_count || users.length);
  const syncWarning = configSyncWarning(node);
  const desired = number(node.desired_config_revision), applied = number(node.applied_config_revision);
  const deleteBlock = status.tone === "ok" ? "在线节点不能删除，先停掉节点服务" : usersCount > 0 ? `节点上还有 ${usersCount} 个账号，先迁走` : "";

  const collect = async () => { setError(""); await onCollect(); setReloadKey((value) => value + 1); };
  const save = async (patch: { name?: string; public_url?: string }) => { await updateNode(token!, node.id, patch); await onReload(); toast("已保存节点配置"); };
  const saveName = async (next: string) => {
    if (!next) throw new Error("节点名称不能为空");
    if (next.length > LIMITS.nodeName) throw new Error(`节点名称不能超过 ${LIMITS.nodeName} 个字符`);
    await save({ name: next });
  };
  const savePublicUrl = (next: string) => {
    if (next.length > LIMITS.nodePublicUrl) throw new Error(`公开地址不能超过 ${LIMITS.nodePublicUrl} 个字符`);
    return save({ public_url: next });
  };
  const onDelete = async () => {
    setConfirmDelete(false); setBusy(true); setError("");
    try {
      if (node.status !== "disabled") await updateNode(token!, node.id, { status: "disabled" });
      await deleteNode(token!, node.id);
      onDeleted();
    } catch (reason) { setError(message(reason)); } finally { setBusy(false); }
  };

  const pct = (value: number | null) => (value === null ? "—" : value.toFixed(value >= 10 ? 0 : 1));
  const meter = (value: number | null) => value === null ? undefined : <Meter value={value} label="" />;
  const collectedAt = pick(row.snapshot, "cached_at", "collected_at");

  return <>
    <header className="nw-dh">
      <div className="nw-dh-main">
        <h2 className="nw-name">
          <InlineText value={node.name} placeholder="未命名" onSave={saveName} />
          <StatusDot tone={dotTone(status.tone)}>{status.label}</StatusDot>
          {stale && <span className="nw-sub" title="超过 30 秒没更新，点「立即采集」重新拉取">快照已过期</span>}
        </h2>
        <div className="nw-addr">
          <span className="nw-addr-url">
            <span title="客户端直连节点用这个地址，填错会导致能登录但发不出消息。留空表示未配置。">公开地址</span>
            <InlineText mono value={node.public_url || ""} placeholder="未配置公开地址 · 点击填写" onSave={savePublicUrl} />
            {node.public_url && <Copyable text={node.public_url} mono={false}>复制</Copyable>}
          </span>
          <span>心跳 <RelTime value={node.last_heartbeat_at} /></span>
        </div>
      </div>
      <div className="nw-dh-acts">
        <button type="button" className="secondary" disabled={collecting} onClick={() => void collect()}><IconRefresh />{collecting ? "采集中…" : "立即采集"}</button>
        <button type="button" onClick={() => navigate(`/upgrades?node=${encodeURIComponent(node.id)}&action=image`)}>升级…</button>
        <MoreMenu items={[
          { key: "engines", label: "引擎版本与更新", onClick: () => navigate(`/upgrades?node=${encodeURIComponent(node.id)}`) },
          { key: "adopt", label: "接管节点…", onClick: () => onDeploy("adopt") },
          { key: "reinstall", label: "重装节点…", onClick: () => onDeploy("reinstall") },
          { key: "delete", label: "删除节点…", danger: true, divider: true, disabled: !!deleteBlock || busy, reason: deleteBlock || "处理中…", onClick: () => setConfirmDelete(true) },
        ]} />
      </div>
    </header>

    {(error || row.error || status.warning) && <div className="nw-notes">
      {error && <ErrorBar onRetry={() => void collect()}>{error}</ErrorBar>}
      {row.error && <ErrorBar onRetry={() => void collect()}>运行数据不可用：{row.error}</ErrorBar>}
      <Note value={status.warning} />
    </div>}

    <DetailLayout aside={<>
      <PropGroup title="资源" action={collectedAt ? <>采集于 <RelTime value={String(collectedAt)} /></> : undefined}>
        <AsideStat label="CPU" value={pct(cpu)} unit={cpu === null ? undefined : "%"} meter={meter(cpu)} sub={cpu === null ? "不可用" : undefined} />
        <AsideStat label="内存" value={pct(mem.value)} unit={mem.value === null ? undefined : "%"} meter={meter(mem.value)} sub={mem.value === null ? "不可用" : mem.used !== null ? `${bytes(mem.used)} / ${bytes(mem.total)}` : undefined} />
        <AsideStat label="磁盘" value={pct(disk.value)} unit={disk.value === null ? undefined : "%"} meter={meter(disk.value)} sub={disk.value === null ? "不可用" : disk.used !== null ? `${bytes(disk.used)} / ${bytes(disk.total)}` : undefined} />
        <div className="nw-space-acts">
          <button type="button" className="secondary sm" onClick={() => navigate(`/space?node=${encodeURIComponent(node.id)}`)}>清理空间</button>
          <button type="button" className="quiet sm" onClick={() => onTab("data")}>浏览数据目录</button>
        </div>
        <AsideStat label="运行中会话" value={sessionCount === null ? "—" : count(sessionCount)} sub={sessionCount === null ? "不可用" : undefined} onClick={() => onTab("sessions")} />
        <AsideStat label="Agent 进程" value={processCount === null ? "—" : count(processCount)} sub={processCount === null ? "不可用" : undefined} onClick={() => onTab("accounts")} />
      </PropGroup>
      <NodeUsageLeader nodeId={node.id} />
      <PropGroup title="节点">
        <Prop label="节点 ID"><Copyable text={node.id} /></Prop>
        <Prop label="节点镜像版本"><span className="mono">{node.server_version || node.version || "未知"}</span></Prop>
        <Prop label="创建时间">{time(node.created_at)}</Prop>
      </PropGroup>
      <div>
        <PropGroup title="配置同步">
          <Prop label="同步状态"><StatusDot tone={syncWarning ? "bad" : "ok"}>{syncWarning ? "未同步" : node.config_sync_status === "failed" ? "失败" : "已同步"}</StatusDot></Prop>
          <Prop label="配置版本">{applied !== null || desired !== null ? `节点 r${applied ?? "?"} / 目标 r${desired ?? "?"}` : "不可用"}</Prop>
          <Prop label="最近应用">{node.config_applied_at ? <RelTime value={node.config_applied_at} /> : "不可用"}</Prop>
        </PropGroup>
        <Note value={syncWarning} />
        <Note tone="bare" value="控制面把平台配置下发到节点；没同步完成时该节点上的账号不能迁移。" />
      </div>
    </>}>
      <nav className="tabs flush" role="tablist">
        {TABS.map((item) => <button key={item.id} type="button" role="tab" aria-selected={tab === item.id} className={`tab${tab === item.id ? " active" : ""}`} onClick={() => onTab(item.id)}>
          {item.label}{item.id === "accounts" && users.length > 0 ? <span className="nw-tab-n">{users.length}</span> : null}
        </button>)}
      </nav>

      {tab === "accounts" && <AccountsTab users={users} collecting={collecting} onCollect={() => void collect()} host={{ cpu, memUsed: mem.used, memTotal: mem.total, diskUsed: disk.used, diskTotal: disk.total }} />}
      {tab === "sessions" && <SessionsTab nodeId={node.id} operators={operators} users={users} reloadKey={reloadKey} />}
      {tab === "data" && <SpaceBrowser token={token!} target={{ nodeId: node.id }} />}
      {tab === "engines" && <EnginesTab nodeId={node.id} installed={versions[node.id]} latest={latest} reloadKey={reloadKey}
        onUpgrade={(engine) => navigate(`/upgrades?node=${encodeURIComponent(node.id)}&engine=${engine}`)} />}
    </DetailLayout>

    <ConfirmDialog
      open={confirmDelete}
      title={`删除节点 ${node.name}？`}
      body="节点记录和它的接入凭证一起删除，不可恢复。节点服务之后再报到会被拒绝；重新接入需通过添加节点向导。"
      confirmLabel="永久删除"
      danger
      busy={busy}
      requiredInput={node.name}
      inputLabel={`输入节点名称 ${node.name} 以确认`}
      onConfirm={() => void onDelete()}
      onCancel={() => setConfirmDelete(false)}
    />
  </>;
}
