// 团队空间删除时没能自动清掉的数字员工账号（节点离线等），在这里列出并手动删除。
import { useState } from "react";
import { Link } from "react-router-dom";
import { deleteOperator, type ControlPlaneOperator } from "../../api";
import ConfirmDialog from "../../components/ConfirmDialog";
import { Section, toast } from "../../components/ui";
import { message } from "../operatorShared";

export default function Orphans({ token, rows, onChanged }: { token: string; rows: ControlPlaneOperator[]; onChanged: () => void }) {
  const [target, setTarget] = useState<ControlPlaneOperator | null>(null);
  const [busy, setBusy] = useState(false);
  if (!rows.length) return null;

  const remove = async () => {
    if (!target) return;
    setBusy(true);
    try {
      await deleteOperator(token, target.id);
      toast("已删除遗留账号");
      setTarget(null);
      onChanged();
    } catch (e) {
      toast(message(e), { ms: 8000 });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section title="已删空间遗留的数字员工" desc="删除空间后未能清理的员工工位和节点账号，可在此手动删除。" flush>
      <div className="ltable">
        <table>
          <thead>
            <tr><th>员工</th><th>登录名</th><th>节点</th><th /></tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td><Link className="link cell-trunc" title={row.display_name || row.username} to={`/operators/${encodeURIComponent(row.id)}`}>{row.display_name || row.username}</Link></td>
                <td className="muted">{row.username}</td>
                <td className="muted">{row.home_node_name || "—"}</td>
                <td className="r"><button type="button" className="danger sm" onClick={() => setTarget(row)}>删除</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ConfirmDialog
        open={!!target}
        title="删除遗留的数字员工账号"
        body={`将删除 ${target?.display_name || target?.username || ""}：节点上的 Linux 用户和工位一并清除，不可恢复。`}
        confirmLabel="确认删除"
        danger
        busy={busy}
        onConfirm={() => void remove()}
        onCancel={() => setTarget(null)}
      />
    </Section>
  );
}
