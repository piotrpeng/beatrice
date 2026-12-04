import { useEffect, useState } from "react";
import { rpc } from "../../api";
import { useAuth } from "../../auth";
import { ErrorBar, PropGroup } from "../../components/ui";

type Config = {
  leader_id: string | null;
  candidates: { id: string; name: string }[];
};
export default function NodeUsageLeader({ nodeId }: { nodeId: string }) {
  const { token } = useAuth();
  const [config, setConfig] = useState<Config | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setConfig(null);
    setError("");
    void rpc<Config>(token!, "admin_node_usage_leader_get", {
      node_id: nodeId,
    }).then(
      (value) => {
        if (live) setConfig(value);
      },
      (e) => {
        if (live) setError(String(e));
      },
    );
    return () => {
      live = false;
    };
  }, [nodeId, token, attempt]);
  const save = async (userId: string) => {
    setBusy(true);
    setError("");
    try {
      setConfig(
        await rpc<Config>(token!, "admin_node_usage_leader_set", {
          node_id: nodeId,
          user_id: userId || null,
        }),
      );
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <PropGroup title="节点组长">
      {error && <ErrorBar onRetry={() => setAttempt(v => v + 1)}>{error}</ErrorBar>}
      <select
        aria-label="节点组长"
        value={config?.leader_id || ""}
        disabled={!config || busy}
        style={{ width: "100%", minWidth: 0 }}
        onChange={(e) => void save(e.target.value)}
      >
        <option value="">未指定</option>
        {config?.candidates.map((u) => (
          <option key={u.id} value={u.id}>
            {u.name}
          </option>
        ))}
      </select>
      <p className="muted">
        可在客户端查看本节点用量和成员当前额度窗口，仅有查看权限。
      </p>
    </PropGroup>
  );
}
