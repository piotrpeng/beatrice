// 列表底部的批量操作条：分配节点（只对未分配的）、改模型分组、停用、恢复、清理空间（带着所选账号去空间清理页）。逐个执行，汇总成功 / 失败。
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { assignOperatorNode, setOperatorModelGroup, type ControlPlaneNode, type ModelGroup } from "../../api";
import { accountName } from "../../components/AccountLabel";
import ConfirmDialog from "../../components/ConfirmDialog";
import Modal from "../../components/Modal";
import NodeSelect from "../../components/NodeSelect";
import { toast } from "../../components/ui";
import { CONFIRM_BODY, isAi, lifecycleOf, message, setOperatorLifecycle, type OperatorRow } from "../operatorShared";

type Dialog = null | "assign" | "group" | "suspend";

export default function BulkBar({
  token,
  picked,
  nodes,
  groups,
  onClear,
  onDone,
  onError,
}: {
  token: string;
  picked: OperatorRow[];
  nodes: ControlPlaneNode[];
  groups: ModelGroup[];
  onClear: () => void;
  onDone: () => Promise<void>;
  onError: (text: string) => void;
}) {
  const navigate = useNavigate();
  const [dialog, setDialog] = useState<Dialog>(null);
  const [busy, setBusy] = useState(false);
  const [nodeId, setNodeId] = useState("");
  const [groupId, setGroupId] = useState("");

  const unassigned = picked.filter((row) => !row.home_node_id);
  // 数字员工不能在账号管理里停用（服务端回 409），要到团队空间里归档；所选中的数字员工跳过
  const suspendable = picked.filter((row) => !isAi(row) && lifecycleOf(row) !== "suspended");
  const skippedAi = picked.filter((row) => isAi(row) && lifecycleOf(row) !== "archived").length;
  const resumable = picked.filter((row) => lifecycleOf(row) !== "active");

  const runBatch = async (verb: string, targets: OperatorRow[], fn: (row: OperatorRow) => Promise<unknown>) => {
    setBusy(true);
    onError("");
    let ok = 0;
    const failed: string[] = [];
    for (const row of targets) {
      try {
        await fn(row);
        ok += 1;
      } catch (e) {
        failed.push(`${accountName(row)}：${message(e)}`);
      }
    }
    if (failed.length) onError(`${verb}失败 ${failed.length} 个：\n${failed.join("\n")}`);
    toast(`${verb}：成功 ${ok} 个${failed.length ? `，失败 ${failed.length} 个` : ""}`, { ms: failed.length ? 8000 : undefined });
    setDialog(null);
    onClear();
    try {
      await onDone();
    } catch (e) {
      onError(message(e));
    }
    setBusy(false);
  };

  return (
    <>
      <div className="acc-bulk">
        <b>{picked.length} 个已选</b>
        <button
          className="secondary sm"
          disabled={busy || !unassigned.length}
          title={unassigned.length ? undefined : "所选账号都已有归属节点；换节点属于迁移，请到账号详情或把账号拖到别的节点上"}
          onClick={() => { setNodeId(""); setDialog("assign"); }}
        >分配节点</button>
        <button className="secondary sm" disabled={busy} onClick={() => { setGroupId(""); setDialog("group"); }}>模型分组</button>
        <button className="secondary sm" disabled={busy || !suspendable.length} onClick={() => setDialog("suspend")}>停用</button>
        <button
          className="secondary sm"
          disabled={busy || !resumable.length}
          onClick={() => void runBatch("恢复启用", resumable, (row) => setOperatorLifecycle(token, row.id, "active"))}
        >恢复</button>
        <button
          className="secondary sm"
          disabled={busy || !picked.some((row) => row.home_node_id)}
          onClick={() => navigate(`/space?users=${picked.filter((row) => row.home_node_id).map((row) => encodeURIComponent(row.id)).join(",")}`)}
        >清理空间</button>
        <button className="quiet sm" onClick={onClear}>取消</button>
      </div>

      <Modal
        open={dialog === "assign"}
        title={`为 ${unassigned.length} 个账号分配节点`}
        onClose={() => setDialog(null)}
        footer={
          <>
            <button type="button" className="secondary" onClick={() => setDialog(null)} disabled={busy}>取消</button>
            <button type="button" disabled={busy || !nodeId} onClick={() => void runBatch("分配节点", unassigned, (row) => assignOperatorNode(token, row.id, nodeId))}>
              {busy ? "处理中…" : "分配"}
            </button>
          </>
        }
      >
        <p className="muted">
          只对「未分配节点」的账号分配。
          {picked.length > unassigned.length && `所选中另有 ${picked.length - unassigned.length} 个已有归属节点，会跳过：换节点属于迁移（要搬数据），请到账号详情或把账号拖到别的节点上。`}
        </p>
        <NodeSelect nodes={nodes} value={nodeId} onChange={setNodeId} required />
      </Modal>

      <Modal
        open={dialog === "group"}
        title={`为 ${picked.length} 个账号改模型分组`}
        onClose={() => setDialog(null)}
        footer={
          <>
            <button type="button" className="secondary" onClick={() => setDialog(null)} disabled={busy}>取消</button>
            <button type="button" disabled={busy} onClick={() => void runBatch("改模型分组", picked, (row) => setOperatorModelGroup(token, row.id, groupId || null))}>
              {busy ? "处理中…" : "应用"}
            </button>
          </>
        }
      >
        <label>
          分组
          <select value={groupId} onChange={(e) => setGroupId(e.target.value)}>
            <option value="">不挂分组（按平台默认分组）</option>
            {groups.map((group) => <option key={group.id} value={group.id}>{group.name}</option>)}
          </select>
        </label>
      </Modal>

      <ConfirmDialog
        open={dialog === "suspend"}
        title={`停用 ${suspendable.length} 个账号？`}
        body={skippedAi ? `${CONFIRM_BODY.suspend}所选中的 ${skippedAi} 个数字员工会跳过，要到团队空间里归档。` : CONFIRM_BODY.suspend}
        confirmLabel="确认停用"
        danger
        busy={busy}
        onConfirm={() => void runBatch("停用", suspendable, (row) => setOperatorLifecycle(token, row.id, "suspended"))}
        onCancel={() => setDialog(null)}
      />
    </>
  );
}
