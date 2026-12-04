import { FormEvent, useMemo, useState } from "react";
import { provisionLdapUsers, type ControlPlaneNode, type LdapDirectoryEntry, type LdapProvisionResult } from "../../api";
import Modal from "../../components/Modal";
import NodeSelect, { nodeStatus } from "../../components/NodeSelect";
import { Segmented } from "../../components/ui";
import { message } from "../operatorShared";
import { suggestUsername } from "./CreateOperatorModal";
import { USERNAME_RE } from "../../fieldLimits";

type Mode = "auto" | "same";

/** 能分人的节点：没停用的。离线节点也能选，但自动分配只用在线的。 */
const usable = (nodes: ControlPlaneNode[]) => nodes.filter((n) => n.status !== "disabled" && n.enabled !== false);

/** 自动分配：每次把下一个人放到「现有人数 + 已分到人数」最少的在线节点。 */
export function spreadOverNodes(names: string[], nodes: ControlPlaneNode[]): Record<string, string> {
  const online = usable(nodes).filter((n) => n.status === "online");
  const load = new Map(online.map((n) => [n.id, n.users_count || 0]));
  const out: Record<string, string> = {};
  for (const name of names) {
    const best = [...online].sort((a, b) => (load.get(a.id)! - load.get(b.id)!) || a.name.localeCompare(b.name))[0];
    if (!best) break;
    out[name] = best.id;
    load.set(best.id, load.get(best.id)! + 1);
  }
  return out;
}

/** 给勾选的一批域账号开号：先预览每人分到哪个节点，不满意逐个改；账号名默认取域账号名、可改。
 *  开完逐条列结果，失败的留在表里可以改了再开。 */
export default function BatchProvisionModal({
  token,
  nodes,
  entries,
  onClose,
  onDone,
}: {
  token: string;
  nodes: ControlPlaneNode[];
  entries: LdapDirectoryEntry[];
  onClose: () => void;
  /** 至少开成一个后关窗时回调，父组件刷新 */
  onDone: () => void;
}) {
  const [pending, setPending] = useState(entries);
  const [names, setNames] = useState<Record<string, string>>(() => Object.fromEntries(entries.map((e) => [e.ldap_username, suggestUsername(e.ldap_username)])));
  const [mode, setMode] = useState<Mode>("auto");
  const [sameNode, setSameNode] = useState("");
  const [placed, setPlaced] = useState<Record<string, string>>(() => spreadOverNodes(entries.map((e) => e.ldap_username), nodes));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [failed, setFailed] = useState<Record<string, string>>({});
  const [created, setCreated] = useState<LdapProvisionResult[]>([]);

  const choices = usable(nodes);
  const nodeName = (id: string) => nodes.find((n) => n.id === id)?.name || id;

  const switchMode = (next: Mode) => {
    setMode(next);
    if (next === "auto") setPlaced(spreadOverNodes(pending.map((e) => e.ldap_username), nodes));
    else setPlaced(Object.fromEntries(pending.map((e) => [e.ldap_username, sameNode])));
  };
  const pickSame = (id: string) => {
    setSameNode(id);
    setPlaced(Object.fromEntries(pending.map((e) => [e.ldap_username, id])));
  };

  // 预览：每个节点现有多少人、这批分到多少
  const summary = useMemo(() => {
    const added = new Map<string, number>();
    for (const e of pending) {
      const id = placed[e.ldap_username];
      if (id) added.set(id, (added.get(id) || 0) + 1);
    }
    return [...added.entries()].map(([id, n]) => {
      const node = nodes.find((x) => x.id === id);
      return { id, name: nodeName(id), before: node?.users_count || 0, added: n, warn: node ? nodeStatus(node).warning : "" };
    });
  }, [pending, placed, nodes]); // eslint-disable-line react-hooks/exhaustive-deps

  const close = () => (created.length ? onDone() : onClose());

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const { results } = await provisionLdapUsers(
        token,
        pending.map((e) => ({
          ldap_username: e.ldap_username,
          username: (names[e.ldap_username] || "").trim(),
          node_id: placed[e.ldap_username],
          display_name: e.display_name,
        })),
      );
      const ok = results.filter((r) => r.ok);
      setCreated((prev) => [...prev, ...ok]);
      setFailed(Object.fromEntries(results.filter((r) => !r.ok).map((r) => [r.ldap_username, r.error || "失败"])));
      setPending((prev) => prev.filter((e) => !ok.some((r) => r.ldap_username === e.ldap_username)));
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };

  const done = pending.length === 0;
  const unplaced = pending.filter((e) => !placed[e.ldap_username]).length;
  const ready = !busy && unplaced === 0 && pending.every((e) => USERNAME_RE.test((names[e.ldap_username] || "").trim()));

  return (
    <Modal
      open
      wide
      title={`批量开号（${entries.length} 人）`}
      onClose={close}
      footer={
        done ? (
          <button type="button" onClick={close}>完成</button>
        ) : (
          <>
            <button type="button" className="secondary" onClick={close} disabled={busy}>{created.length ? "关闭" : "取消"}</button>
            <button type="submit" form="batch-provision-form" disabled={!ready}>
              {busy ? "开号中…" : `开号 ${pending.length} 人`}
            </button>
          </>
        )
      }
    >
      <form id="batch-provision-form" onSubmit={submit}>
        {created.length > 0 && <p className="muted">已开号 {created.length} 人，他们用域账号密码登录。{!done && "下面没开成的改一下再开。"}</p>}
        {!done && (
          <>
            <p className="muted">开号后使用域账号密码登录。</p>
            <div className="form-section">
              <div className="form-section-title">节点分配</div>
              <Segmented<Mode>
                value={mode}
                onChange={switchMode}
                options={[{ value: "auto", label: "自动分到人少的节点" }, { value: "same", label: "都放到同一个节点" }]}
              />
              {mode === "same" && <NodeSelect nodes={nodes} value={sameNode} onChange={pickSame} required />}
              {mode === "auto" && unplaced > 0 && <p className="err">没有在线节点可以自动分配，改成「都放到同一个节点」手动选。</p>}
              {summary.length > 0 && (
                <ul className="muted">
                  {summary.map((s) => (
                    <li key={s.id}>
                      {s.name}：{s.before} 人 → {s.before + s.added} 人（这批 {s.added} 人）{s.warn && <span className="err"> {s.warn}</span>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="ltable">
              <table>
                <thead>
                  <tr>
                    <th>域账号</th>
                    <th>姓名</th>
                    <th>Kwork 账号名</th>
                    <th>节点</th>
                  </tr>
                </thead>
                <tbody>
                  {pending.map((e) => (
                    <tr key={e.ldap_username}>
                      <td className="mono">{e.ldap_username}</td>
                      <td>{e.display_name}</td>
                      <td>
                        <input
                          className="sinput mono"
                          aria-label={`${e.ldap_username} 的 Kwork 账号名`}
                          value={names[e.ldap_username] || ""}
                          maxLength={64}
                          onChange={(ev) => setNames((m) => ({ ...m, [e.ldap_username]: ev.target.value }))}
                        />
                        {names[e.ldap_username] && !USERNAME_RE.test(names[e.ldap_username].trim()) && <p className="err">只能用字母、数字和 . _ -，1 到 64 个字符</p>}
                        {failed[e.ldap_username] && <p className="err">{failed[e.ldap_username]}</p>}
                      </td>
                      <td>
                        <select
                          aria-label={`${e.ldap_username} 分到的节点`}
                          value={placed[e.ldap_username] || ""}
                          onChange={(ev) => setPlaced((m) => ({ ...m, [e.ldap_username]: ev.target.value }))}
                        >
                          <option value="" disabled>选节点</option>
                          {choices.map((n) => (
                            <option key={n.id} value={n.id}>
                              {n.name}{n.status !== "online" ? `（${nodeStatus(n).label}）` : ""}
                            </option>
                          ))}
                        </select>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
        {error && <p className="err">{error}</p>}
      </form>
    </Modal>
  );
}
