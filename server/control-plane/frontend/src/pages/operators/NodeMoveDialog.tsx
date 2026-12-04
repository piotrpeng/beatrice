// 详情页改归属节点的弹窗：迁移向导（选目标 → 自动预检 → 开始迁移）和「仅改归属（不搬数据）」。未分配节点时后者就是「分配」。
import { useEffect, useState } from "react";
import { assignOperatorNode, planOperatorMigration, startOperatorMigration, type MigrationPlan } from "../../api";
import Modal from "../../components/Modal";
import NodeSelect from "../../components/NodeSelect";
import { message } from "../operatorShared";
import { MIGRATE_NOTICE, nodeLabelOf, PlanSummary } from "./migrationParts";
import type { DetailCtx, NodeMoveMode } from "./types";

export default function NodeMoveDialog({ ctx, mode, onClose }: { ctx: DetailCtx; mode: NodeMoveMode; onClose: () => void }) {
  const { operator, nodes, token, migration } = ctx;
  const migrate = mode === "migrate";
  const homeId = operator.home_node_id || "";
  const [target, setTarget] = useState("");
  const [plan, setPlan] = useState<MigrationPlan | null>(null);
  const [planning, setPlanning] = useState(false);
  const [acked, setAcked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);

  const aiBusy = operator.employee?.active_runs ?? 0;
  const running = migration?.state === "running";
  const blocked = plan !== null && plan.blockers.length > 0;

  // 选好目标就自动预检；换目标时作废上一次结果
  useEffect(() => {
    setPlan(null);
    setError("");
    if (!migrate || !target) return;
    let live = true;
    setPlanning(true);
    planOperatorMigration(token, operator.id, target)
      .then((result) => live && setPlan(result))
      .catch((e) => live && setError(message(e)))
      .finally(() => live && setPlanning(false));
    return () => {
      live = false;
    };
  }, [migrate, target, token, operator.id, retry]);

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      if (migrate) {
        await ctx.run(
          async () => { ctx.setMigration((await startOperatorMigration(token, operator.id, target)).migration); },
          "迁移已启动",
          { reload: "none", rethrow: true },
        );
      } else {
        await ctx.run(() => assignOperatorNode(token, operator.id, target), homeId ? "归属节点已更新；原节点数据未迁移。" : `已把 ${operator.username} 分配到 ${nodeLabelOf(nodes, target)}`, { reload: "both", rethrow: true });
      }
      onClose();
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  };

  const title = migrate ? `迁移 ${operator.username} 到其它节点` : homeId ? `仅改归属：${operator.username}` : `分配 ${operator.username} 到节点`;
  const needAck = !migrate && !!homeId;
  const disabled = busy || !target || target === homeId || aiBusy > 0 || (migrate ? planning || !plan || blocked || running : needAck && !acked);

  return (
    <Modal
      open
      title={title}
      onClose={busy ? () => undefined : onClose}
      footer={
        <>
          <button type="button" className="secondary" onClick={onClose} disabled={busy}>取消</button>
          <button type="button" className={needAck ? "danger" : ""} disabled={disabled} onClick={() => void submit()}>
            {busy ? "处理中…" : migrate ? "开始迁移" : homeId ? "仅改归属，不搬数据" : "分配"}
          </button>
        </>
      }
    >
      {aiBusy > 0 && <p className="resource-warning">这个数字员工还有 {aiBusy} 个运行在排队或进行中，不能迁移，先在团队里停掉。</p>}
      {migrate && running && <p className="resource-warning">已有一个迁移在进行中，等它结束后再发起新的。</p>}
      {migrate && <p className="resource-warning">{MIGRATE_NOTICE}</p>}
      {!migrate && <p className="muted">{homeId ? "只改归属记录，不搬任何数据；用户在目标节点得到一个空环境，原节点上的数据原地保留。" : "只记录归属，不搬数据；用户之后在该节点上得到一个全新环境。"}</p>}
      <div className="acc-route">
        <span>{homeId ? operator.home_node_name || nodeLabelOf(nodes, homeId) : "未分配"}</span>
        <span className="faint">→</span>
        <span>{target ? nodeLabelOf(nodes, target) : "请选择目标节点"}</span>
      </div>
      <NodeSelect label="目标节点" nodes={nodes.filter((node) => node.id !== homeId)} value={target} onChange={setTarget} required disabled={busy} />
      {migrate && planning && <p className="muted">正在预检…</p>}
      {migrate && plan && <PlanSummary plan={plan} operator={operator} />}
      {needAck && target && (
        <label className="acc-ack">
          <input type="checkbox" checked={acked} onChange={(e) => setAcked(e.target.checked)} />
          <span>我知道不会搬数据，用户在目标节点得到的是空环境</span>
        </label>
      )}
      {error && <p className="err">{error}{migrate && target && !plan && !planning && <> <button type="button" className="secondary sm" onClick={() => setRetry((n) => n + 1)}>重新预检</button></>}</p>}
    </Modal>
  );
}
