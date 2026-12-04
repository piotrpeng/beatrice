// 改归属节点的确认框：有节点 → 先预检再开始迁移；没节点 → 直接分配。列表拖拽和详情里改节点共用。
import { useEffect, useState } from "react";
import {
  assignOperatorNode,
  planOperatorMigration,
  startOperatorMigration,
  type ControlPlaneNode,
  type MigrationPlan,
} from "../../api";
import Modal from "../../components/Modal";
import { nodeStatus } from "../../components/NodeSelect";
import { StatusDot, toast } from "../../components/ui";
import { message, type OperatorRow } from "../operatorShared";
import { dotTone } from "./data";
import { MIGRATE_NOTICE, nodeLabelOf, PlanSummary } from "./migrationParts";

export type NodeChangeResult = { started: boolean };

export default function NodeChangeDialog({
  token,
  operator,
  nodes,
  targetId,
  onClose,
  onDone,
}: {
  token: string;
  operator: OperatorRow;
  nodes: ControlPlaneNode[];
  targetId: string;
  onClose: () => void;
  onDone: (result: NodeChangeResult) => void;
}) {
  const assignOnly = !operator.home_node_id;
  const [plan, setPlan] = useState<MigrationPlan | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(!assignOnly);
  const target = nodes.find((node) => node.id === targetId);
  const state = target ? nodeStatus(target) : null;

  useEffect(() => {
    if (assignOnly) return;
    let live = true;
    planOperatorMigration(token, operator.id, targetId)
      .then((result) => live && setPlan(result))
      .catch((e) => live && setError(message(e)))
      .finally(() => live && setBusy(false));
    return () => {
      live = false;
    };
  }, [assignOnly, token, operator.id, targetId]);

  const confirm = async () => {
    setBusy(true);
    setError("");
    try {
      if (assignOnly) {
        await assignOperatorNode(token, operator.id, targetId);
        toast(`已把 ${operator.username} 分配到 ${nodeLabelOf(nodes, targetId)}`);
      } else {
        await startOperatorMigration(token, operator.id, targetId);
        toast("迁移已启动");
      }
      onDone({ started: !assignOnly });
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  };

  const blocked = !assignOnly && (!plan || plan.blockers.length > 0);
  return (
    <Modal
      open
      title={assignOnly ? `分配 ${operator.username} 到节点` : `迁移 ${operator.username}`}
      onClose={busy ? () => undefined : onClose}
      footer={
        <>
          <button type="button" className="secondary" onClick={onClose} disabled={busy}>取消</button>
          <button type="button" onClick={() => void confirm()} disabled={busy || blocked}>
            {busy ? "处理中…" : assignOnly ? "分配" : "开始迁移"}
          </button>
        </>
      }
    >
      <div className="acc-route">
        <span>{assignOnly ? "未分配" : nodeLabelOf(nodes, operator.home_node_id || "")}</span>
        <span className="faint">→</span>
        <StatusDot tone={dotTone(state?.tone || "neutral")}>{nodeLabelOf(nodes, targetId)}</StatusDot>
      </div>
      {assignOnly ? (
        <p className="muted">只记录归属，不搬数据；用户之后在该节点上得到一个全新环境。</p>
      ) : (
        <>
          <p className="resource-warning">{MIGRATE_NOTICE}</p>
          {busy && !plan && <p className="muted">正在预检…</p>}
          {plan && <PlanSummary plan={plan} operator={operator} />}
        </>
      )}
      {state?.warning && assignOnly && <p className="err">{state.warning}</p>}
      {error && <p className="err">{error}</p>}
    </Modal>
  );
}
