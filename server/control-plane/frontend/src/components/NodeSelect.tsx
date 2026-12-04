import type { ControlPlaneNode } from "../api";
import { enumLabel } from "../labels";

export function nodeStatus(node: ControlPlaneNode): { label: string; tone: string; warning: string } {
  const status = String(node.status || "offline").toLowerCase();
  if (status === "online" || status === "healthy" || status === "ready") {
    return { label: "在线", tone: "ok", warning: "" };
  }
  if (status === "degraded") {
    return { label: "状态异常", tone: "warn", warning: "该节点状态异常，分配前请确认运行情况。" };
  }
  if (status === "offline") {
    return { label: "离线", tone: "danger", warning: "该节点当前离线，分配后用户将暂时无法连接。" };
  }
  return { label: enumLabel(node.status), tone: "neutral", warning: "该节点状态未知，分配前请确认运行情况。" };
}

export default function NodeSelect({
  nodes,
  value,
  onChange,
  required = false,
  disabled = false,
  label = "归属节点",
}: {
  nodes: ControlPlaneNode[];
  value: string;
  onChange: (nodeId: string) => void;
  required?: boolean;
  disabled?: boolean;
  label?: string;
}) {
  const selected = nodes.find((node) => node.id === value);
  const status = selected ? nodeStatus(selected) : null;

  return (
    <label className="node-select">
      {label}
      <select value={value} onChange={(event) => onChange(event.target.value)} required={required} disabled={disabled}>
        <option value="" disabled>请选择节点</option>
        {nodes.map((node) => {
          const current = nodeStatus(node);
          return <option key={node.id} value={node.id}>{node.name} · {current.label}</option>;
        })}
      </select>
      {status?.warning && <span className={`node-select-warning ${status.tone}`}>{status.warning}</span>}
      {!nodes.length && <span className="node-select-warning danger">暂无节点，无法完成账号分配。</span>}
    </label>
  );
}
